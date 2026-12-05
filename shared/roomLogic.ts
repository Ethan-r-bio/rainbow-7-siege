import {
  ATTACK_SPAWNS, ATTACKERS, DEFENDERS, MAX_ROOM_MEMBERS, MISSIONS, PROTOCOL_VERSION, PVP_TIMINGS, RESUME_GRACE_MS, SITES,
  sanitizeNickname, type OperatorId, type Squad,
} from './constants.ts';
import type { ActorSnapshot, ClientMessage, FastEvent, GameEvent, MemberInfo, RoomState, RoundInfo, ServerMessage } from './protocol.ts';
import { teamOf } from './protocol.ts';
import { mulberry32, pick } from './rng.ts';

/**
 * Transport-agnostic authoritative room logic.
 *
 * Runs inside the Cloudflare Durable Object (one instance per 6-char room code)
 * and, for offline/LAN testing, inside the "host" browser tab of the
 * BroadcastChannel loopback transport. It owns: membership, squads/loadouts,
 * round generation (random mission + site + day/night), phase timers,
 * win conditions and the destruction log replayed to late joiners.
 */
export interface RoomIO {
  send(connId: string, msg: ServerMessage): void;
  broadcast(msg: ServerMessage, exceptConn?: string): void;
  now(): number;
  setTimer(ms: number, fn: () => void): unknown;
  clearTimer(handle: unknown): void;
  random(): number;
}

const MAX_LOG = 6000;
/** trust-boundary caps: a buggy or hostile client must not be able to exhaust the host tab / Durable Object */
const MAX_SNAPSHOTS = 16;
const MAX_FAST = 16;
const MAX_CELLS = 4096;
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_STR = 64;
const RELAYS_PER_SEC = 90;
const EVENTS_PER_SEC = 150;

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const int = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const str = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_STR;
const vec = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every(num);
const optVec = (v: unknown) => v === undefined || vec(v);
const optBool = (v: unknown) => v === undefined || typeof v === 'boolean';
const optStr = (v: unknown) => v === undefined || str(v);
const optObj = (v: unknown) => v === undefined || (typeof v === 'object' && v !== null);

const EVENT_KINDS = new Set<string>([
  'defuser_planted', 'defuser_disabled', 'defuser_complete', 'secure_complete',
  'hostage_pickup', 'hostage_drop', 'hostage_extracted', 'hostage_killed',
]);
const OPERATORS = new Set<string>([...ATTACKERS, ...DEFENDERS]);
const SPAWNS = new Set<string>(ATTACK_SPAWNS.map((s) => s.id));

export class RoomLogic {
  readonly state: RoomState;
  private conns = new Set<string>();
  private log: GameEvent[] = [];
  private timer: unknown = null;
  private agentCounter = 0;

  constructor(code: string, private io: RoomIO) {
    this.state = { code, phase: 'lobby', hostId: '', members: [], round: null, score: { A: 0, B: 0 }, serverTime: io.now() };
  }

  get connectionCount() { return this.conns.size; }
  /** seats kept for clients that are reconnecting (the DO must not drop the room yet) */
  get awayCount() { return this.away.size; }

  /** host liveness beacon (Trystero): guests end the room after hearing nothing for a while */
  heartbeat() { this.pushState(); }

  /*
   * Connections vs seats: a member is keyed by the connection id it first joined
   * with (its "seat"). After a reconnect the new connection is aliased to that
   * seat, so member ids, actor ids and agent ownership survive a dropped socket.
   */
  private seatOf = new Map<string, string>();
  private connOf = new Map<string, string>();
  private tokens = new Map<string, string>();
  private away = new Map<string, unknown>();
  private logSent = new Map<string, { n: number; round: number }>();
  /** per-connection token buckets, keyed `${seat}:${kind}` */
  private rates = new Map<string, { at: number; n: number }>();

  private seat(conn: string) { return this.seatOf.get(conn) ?? conn; }
  private sendTo(seat: string, msg: ServerMessage) { this.io.send(this.connOf.get(seat) ?? seat, msg); }
  private broadcastExcept(msg: ServerMessage, seat: string) { this.io.broadcast(msg, this.connOf.get(seat) ?? seat); }

  onConnect(connId: string) {
    this.conns.add(connId);
  }

  onDisconnect(conn: string) {
    const seat = this.seat(conn);
    this.seatOf.delete(conn);
    if ((this.connOf.get(seat) ?? seat) !== conn) return; // a stale socket of a seat that already resumed
    this.connOf.delete(seat);
    this.conns.delete(seat);
    if (this.tokens.has(seat) && this.state.members.some((m) => m.ownerId === seat)) {
      // keep the seat for a while: the client reconnects with its resume token
      for (const m of this.state.members) if (m.ownerId === seat) m.away = true;
      this.logSent.set(seat, { n: this.log.length, round: this.state.round?.index ?? -1 });
      this.away.set(seat, this.io.setTimer(RESUME_GRACE_MS, () => this.dropSeat(seat)));
      this.pushState();
      return;
    }
    this.dropSeat(seat);
  }

  private dropSeat(seat: string) {
    const t = this.away.get(seat);
    if (t !== undefined) this.io.clearTimer(t);
    this.away.delete(seat);
    this.tokens.delete(seat);
    this.logSent.delete(seat);
    for (const k of this.rates.keys()) if (k.startsWith(`${seat}:`)) this.rates.delete(k);
    this.state.members = this.state.members.filter((m) => m.ownerId !== seat);
    if (this.state.hostId === seat) this.state.hostId = this.state.members.find((m) => !m.isAgent && !m.away)?.id ?? this.state.members.find((m) => !m.isAgent)?.id ?? '';
    if (this.state.members.length === 0) this.resetToLobby();
    this.checkElimination();
    this.pushState();
  }

  /** hello with a valid resume token: re-attach this connection to its old seat */
  private tryResume(conn: string, r: { id: string; token: string }): boolean {
    if (!r.id || this.tokens.get(r.id) !== r.token || !this.state.members.some((m) => m.ownerId === r.id)) return false;
    const t = this.away.get(r.id);
    if (t !== undefined) this.io.clearTimer(t);
    this.away.delete(r.id);
    const old = this.connOf.get(r.id);
    if (old && old !== conn) this.seatOf.delete(old);
    this.conns.delete(conn);
    this.conns.add(r.id);
    this.seatOf.set(conn, r.id);
    this.connOf.set(r.id, conn);
    for (const m of this.state.members) if (m.ownerId === r.id) m.away = false;
    // only what was logged while the socket was gone (the log restarts each round)
    const sent = this.logSent.get(r.id);
    this.logSent.delete(r.id);
    const sameRound = !!sent && sent.round === (this.state.round?.index ?? -1) && sent.n <= this.log.length;
    this.sendTo(r.id, { type: 'welcome', selfId: r.id, state: this.snapshot(), log: sameRound ? this.log.slice(sent!.n) : this.log, resume: r.token, resumed: true });
    this.pushState();
    return true;
  }

  private newToken() {
    let s = '';
    for (let i = 0; i < 4; i++) s += Math.floor(this.io.random() * 2 ** 32).toString(36);
    return s;
  }

  onMessage(conn: string, msg: ClientMessage) {
    if (msg.type === 'hello' && msg.resume && msg.version === PROTOCOL_VERSION && this.tryResume(conn, msg.resume)) return;
    const connId = this.seat(conn);
    switch (msg.type) {
      case 'hello': {
        if (msg.version !== PROTOCOL_VERSION) {
          this.io.send(conn, { type: 'error', message: `protocol mismatch (server ${PROTOCOL_VERSION}, client ${msg.version}) — hard refresh` });
          return;
        }
        if (this.member(connId)) return; // duplicate hello (retry timer)
        if (this.state.members.length >= MAX_ROOM_MEMBERS) {
          this.io.send(conn, { type: 'error', message: 'room is full' });
          return;
        }
        const nickname = this.uniqueNick(sanitizeNickname(msg.nickname));
        const squad = this.smallerSquad();
        const member: MemberInfo = {
          id: connId, nickname, squad, operator: this.defaultOperator(squad), spawn: 'construction',
          ready: false, isAgent: msg.isAgent, ownerId: connId, alive: this.state.phase === 'lobby', kills: 0, deaths: 0,
        };
        // join mid-round as dead spectator
        if (this.state.phase !== 'lobby') member.alive = false;
        this.state.members.push(member);
        if (!this.state.hostId) this.state.hostId = connId;
        const token = this.newToken();
        this.tokens.set(connId, token);
        this.sendTo(connId, { type: 'welcome', selfId: connId, state: this.snapshot(), log: this.log, resume: token });
        this.pushState(connId);
        return;
      }
      case 'add_agent': {
        if (!this.member(connId)) return;
        if (this.state.members.length >= MAX_ROOM_MEMBERS) {
          this.sendTo(connId, { type: 'error', message: 'room is full' });
          return;
        }
        const id = `${connId}#agent${++this.agentCounter}`;
        const squad = this.smallerSquad();
        this.state.members.push({
          id, nickname: this.uniqueNick(sanitizeNickname(msg.nickname || 'WebMCP-Agent')), squad,
          operator: this.defaultOperator(squad), spawn: 'docks', ready: true, isAgent: true, ownerId: connId,
          alive: this.state.phase === 'lobby', kills: 0, deaths: 0,
        });
        this.pushState();
        return;
      }
      case 'remove_agent': {
        this.state.members = this.state.members.filter((m) => !(m.id === msg.id && m.ownerId === connId && m.isAgent));
        this.pushState();
        return;
      }
      case 'loadout': {
        const m = this.member(msg.actor);
        if (!m || m.ownerId !== connId) return;
        if (msg.squad !== undefined && msg.squad !== 'A' && msg.squad !== 'B') return;
        if (msg.operator !== undefined && !OPERATORS.has(msg.operator)) return;
        if (msg.spawn !== undefined && !SPAWNS.has(msg.spawn)) return;
        if (msg.ready !== undefined && typeof msg.ready !== 'boolean') return;
        if (!this.allow(connId, 'loadout', 30)) return;
        if (msg.squad && this.state.phase === 'lobby') {
          m.squad = msg.squad;
          m.operator = this.defaultOperator(msg.squad);
        }
        if (msg.operator) m.operator = msg.operator;
        if (msg.spawn) m.spawn = msg.spawn;
        if (msg.ready !== undefined) m.ready = msg.ready;
        this.pushState();
        return;
      }
      case 'start_match': {
        if (connId !== this.state.hostId || this.state.phase !== 'lobby') return;
        this.state.score = { A: 0, B: 0 };
        for (const m of this.state.members) { m.kills = 0; m.deaths = 0; }
        this.startRound(0);
        return;
      }
      case 'rtc': {
        const d = msg.data;
        const ok = d.kind === 'ice'
          ? typeof d.candidate?.candidate === 'string' && d.candidate.candidate.length <= 4096
          : (d.kind === 'offer' || d.kind === 'answer') && typeof d.sdp === 'string' && d.sdp.length <= 20_000;
        if (!ok || msg.to === connId || !this.conns.has(msg.to)) return;
        this.sendTo(msg.to, { type: 'rtc', from: connId, data: msg.data });
        return;
      }
      case 'relay': {
        if (!this.member(connId) || !this.allow(connId, 'relay', RELAYS_PER_SEC)) return;
        const snaps = this.validSnaps(connId, msg.snaps);
        const fast = this.validFast(msg.fast);
        if (!snaps.length && !fast.length) return;
        this.broadcastExcept({ type: 'relay', from: connId, snaps, fast: fast.length ? fast : undefined }, connId);
        return;
      }
      case 'event': {
        if (!this.member(connId) || !this.allow(connId, 'event', EVENTS_PER_SEC)) return;
        const ev = this.validEvent(msg.ev);
        if (ev) this.handleEvent(connId, ev);
        return;
      }
      case 'ping': {
        this.io.send(conn, { type: 'pong', t: msg.t, serverTime: this.io.now() });
        return;
      }
    }
  }

  /* ------------------------------------------------------------------ events */
  private handleEvent(connId: string, ev: GameEvent) {
    if (ev.t === 'cells' || ev.t === 'barricade' || ev.t === 'reinforce') {
      if (this.log.length < MAX_LOG) this.log.push(ev);
    }
    this.broadcastExcept({ type: 'event', from: connId, ev }, connId);

    const round = this.state.round;
    if (!round || (this.state.phase !== 'action' && this.state.phase !== 'prep')) return;

    if (ev.t === 'death') {
      const victim = this.member(ev.actor);
      if (victim && victim.alive) {
        victim.alive = false;
        victim.deaths++;
        const killer = this.member(ev.killer);
        if (killer && killer.id !== victim.id) killer.kills++;
        this.checkElimination();
        this.pushState();
      }
      return;
    }
    if (ev.t !== 'objective') return;
    const actor = this.member(ev.actor);
    const actorTeam = actor ? teamOf(actor, round) : 'attack';
    const atk = round.attackSquad;
    const def: Squad = atk === 'A' ? 'B' : 'A';
    switch (ev.kind) {
      case 'defuser_planted':
        if (round.mission === 'bomb' && !round.defuserEndsAt) {
          round.defuserEndsAt = this.io.now() + 30_000;
          this.schedulePhase();
          this.pushState();
        }
        break;
      case 'defuser_disabled':
        if (round.defuserEndsAt) this.endRound(def, 'Defuser disabled');
        break;
      case 'defuser_complete':
        if (round.defuserEndsAt) this.endRound(atk, 'Bomb defused');
        break;
      case 'secure_complete':
        this.endRound(atk, 'Area secured');
        break;
      case 'hostage_extracted':
        this.endRound(atk, 'Hostage extracted');
        break;
      case 'hostage_killed':
        this.endRound(actorTeam === 'attack' ? def : atk, actorTeam === 'attack' ? 'Hostage killed by attackers' : 'Hostage killed by defenders');
        break;
    }
  }

  /* ------------------------------------------------- trust boundary */

  /** one token bucket per connection and kind; rejects floods without dropping normal bursts */
  private allow(conn: string, kind: string, perSec: number): boolean {
    const key = `${conn}:${kind}`;
    const now = this.io.now();
    const b = this.rates.get(key);
    if (!b || now - b.at >= 1000) { this.rates.set(key, { at: now, n: 1 }); return true; }
    if (b.n >= perSec) return false;
    b.n++;
    return true;
  }

  /** only the owner of an actor may send its snapshot; malformed entries are dropped, not trusted */
  private validSnaps(conn: string, value: unknown): ActorSnapshot[] {
    if (!Array.isArray(value)) return [];
    const out: ActorSnapshot[] = [];
    for (const v of value.slice(0, MAX_SNAPSHOTS)) {
      if (!v || typeof v !== 'object') continue;
      const s = v as Partial<ActorSnapshot>;
      if (!str(s.id) || !num(s.t) || !vec(s.p) || !vec(s.v) || !num(s.yaw) || !num(s.pitch) ||
          !num(s.st) || !num(s.lean) || !num(s.w) || !num(s.hp) || typeof s.alive !== 'boolean' ||
          typeof s.ads !== 'boolean' || !optVec(s.dr) || !optBool(s.sx) || !optBool(s.sb) ||
          !optBool(s.sr) || !optBool(s.mt)) continue;
      if (this.member(s.id)?.ownerId !== conn) continue;
      out.push(s as ActorSnapshot);
    }
    return out;
  }

  private validFast(value: unknown): FastEvent[] {
    if (!Array.isArray(value)) return [];
    const out: FastEvent[] = [];
    for (const f of value.slice(0, MAX_FAST)) {
      if (!f || typeof f !== 'object') continue;
      const n = (f as FastEvent).n;
      if (!int(n) || n < 1) continue;
      const ev = this.validEvent((f as FastEvent).ev);
      if (ev) out.push({ n, ev });
    }
    return out;
  }

  /** shallow shape + size check; `null` means reject (the sender already applied it locally, but it must not spread) */
  private validEvent(value: unknown): GameEvent | null {
    if (!value || typeof value !== 'object') return null;
    try { if (JSON.stringify(value).length > MAX_EVENT_BYTES) return null; } catch { return null; }
    const e = value as Record<string, unknown>;
    switch (e.t) {
      case 'cells':
        if (!int(e.panel) || !Array.isArray(e.cells) || e.cells.length > MAX_CELLS || !e.cells.every(int) ||
            !num(e.dmg) || !(e.fr === undefined || e.fr === 0 || e.fr === 1) || !optStr(e.src)) return null;
        break;
      case 'fire':
        if (!str(e.actor) || !vec(e.o) || !vec(e.d) || !str(e.w) || !optBool(e.sup)) return null;
        break;
      case 'hit':
        if (!str(e.target) || !str(e.attacker) || !num(e.dmg) || typeof e.head !== 'boolean') return null;
        break;
      case 'death':
        if (!str(e.actor) || !str(e.killer) || typeof e.head !== 'boolean') return null;
        break;
      case 'barricade':
        if (!int(e.opening) || (e.kind !== 'wood' && e.kind !== 'castle' && e.kind !== 'none')) return null;
        break;
      case 'reinforce':
        if (!int(e.panel) || !str(e.by)) return null;
        break;
      case 'gadget': {
        if (e.op === 'spawn') {
          const g = e.g as Record<string, unknown> | undefined;
          if (!g || typeof g !== 'object' || !str(g.id) || !str(g.type) || !str(g.owner) || !vec(g.p) ||
              !optVec(g.n) || !optVec(g.v) || !optObj(g.data)) return null;
        } else if (e.op === 'remove') {
          if (!str(e.id)) return null;
        } else if (e.op === 'trigger') {
          if (!str(e.id) || !optVec(e.p)) return null;
        } else return null;
        break;
      }
      case 'explosion':
        if (!vec(e.p) || !num(e.r) || !str(e.kind) || !str(e.by)) return null;
        break;
      case 'emp':
        if (!vec(e.p) || !num(e.r) || !str(e.by)) return null;
        break;
      case 'objective':
        if (!EVENT_KINDS.has(e.kind as string) || !str(e.actor) || !optObj(e.data)) return null;
        break;
      case 'spot':
        if (!str(e.target) || !str(e.by) || !optStr(e.team) || !optVec(e.p)) return null;
        break;
      case 'flash':
        if (!vec(e.p) || !vec(e.d) || !str(e.by)) return null;
        break;
      default:
        return null;
    }
    return value as GameEvent;
  }

  /* ------------------------------------------------------------------ rounds */
  private startRound(index: number) {
    const now = this.io.now();
    const seed = Math.floor(this.io.random() * 2 ** 31);
    const rand = mulberry32(seed);
    const mission = pick(MISSIONS, rand);
    const site = pick(SITES, rand).id;
    const timeOfDay = rand() < 0.5 ? 'day' : 'night';
    const attackSquad: Squad = index % 2 === 0 ? 'A' : 'B';
    const round: RoundInfo = {
      index, seed, mission, site, timeOfDay, attackSquad, startedAt: now,
      prepEndsAt: now + PVP_TIMINGS.prepMs, actionEndsAt: now + PVP_TIMINGS.prepMs + PVP_TIMINGS.actionMs,
    };
    this.state.round = round;
    this.state.phase = 'prep';
    this.log = [];
    for (const m of this.state.members) {
      m.alive = true;
      const team = teamOf(m, round);
      const valid = team === 'attack' ? (ATTACKERS as readonly string[]) : (DEFENDERS as readonly string[]);
      if (!valid.includes(m.operator)) m.operator = this.defaultOperator(m.squad, round);
    }
    this.schedulePhase();
    this.pushState();
  }

  private schedulePhase() {
    if (this.timer) this.io.clearTimer(this.timer);
    const r = this.state.round;
    if (!r) return;
    const now = this.io.now();
    let at = 0;
    if (this.state.phase === 'prep') at = r.prepEndsAt;
    else if (this.state.phase === 'action') at = r.defuserEndsAt ?? r.actionEndsAt;
    else if (this.state.phase === 'roundEnd') at = now + PVP_TIMINGS.roundEndMs;
    if (!at) return;
    this.timer = this.io.setTimer(Math.max(0, at - now), () => this.onPhaseTimer());
  }

  private onPhaseTimer() {
    const r = this.state.round;
    if (!r) return;
    if (this.state.phase === 'prep') {
      this.state.phase = 'action';
      this.schedulePhase();
      this.pushState();
    } else if (this.state.phase === 'action') {
      const def: Squad = r.attackSquad === 'A' ? 'B' : 'A';
      if (r.defuserEndsAt) this.endRound(r.attackSquad, 'Defuser completed');
      else this.endRound(def, 'Time expired');
    } else if (this.state.phase === 'roundEnd') {
      const wins = PVP_TIMINGS.winsToMatch;
      if (this.state.score.A >= wins || this.state.score.B >= wins) {
        this.state.phase = 'matchEnd';
        this.timer = this.io.setTimer(12_000, () => { this.resetToLobby(); this.pushState(); });
        this.pushState();
      } else this.startRound(r.index + 1);
    }
  }

  private endRound(winner: Squad, reason: string) {
    const r = this.state.round;
    if (!r || this.state.phase === 'roundEnd' || this.state.phase === 'matchEnd') return;
    r.winner = winner;
    r.reason = reason;
    this.state.score[winner]++;
    this.state.phase = 'roundEnd';
    this.schedulePhase();
    this.pushState();
  }

  private checkElimination() {
    const r = this.state.round;
    if (!r || (this.state.phase !== 'action' && this.state.phase !== 'prep')) return;
    const atk = this.state.members.filter((m) => m.squad === r.attackSquad);
    const def = this.state.members.filter((m) => m.squad !== r.attackSquad);
    if (atk.length === 0 || def.length === 0) return; // solo testing room — never auto-end
    const atkAlive = atk.some((m) => m.alive);
    const defAlive = def.some((m) => m.alive);
    const defSquad: Squad = r.attackSquad === 'A' ? 'B' : 'A';
    if (!atkAlive && !r.defuserEndsAt) this.endRound(defSquad, 'Attackers eliminated');
    else if (!defAlive) this.endRound(r.attackSquad, 'Defenders eliminated');
  }

  private resetToLobby() {
    if (this.timer) this.io.clearTimer(this.timer);
    this.timer = null;
    this.state.phase = 'lobby';
    this.state.round = null;
    this.log = [];
    for (const m of this.state.members) { m.alive = true; m.ready = m.isAgent; }
  }

  /* ----------------------------------------------------------------- helpers */
  private member(id: string) { return this.state.members.find((m) => m.id === id); }

  private smallerSquad(): Squad {
    const a = this.state.members.filter((m) => m.squad === 'A').length;
    const b = this.state.members.length - a;
    return a <= b ? 'A' : 'B';
  }

  private defaultOperator(squad: Squad, round: RoundInfo | null = this.state.round): OperatorId {
    const team = teamOf({ squad }, round);
    const pool = team === 'attack' ? ATTACKERS : DEFENDERS;
    const taken = new Set(this.state.members.map((m) => m.operator));
    return (pool.find((o) => !taken.has(o)) ?? pool[0]) as OperatorId;
  }

  private uniqueNick(n: string): string {
    const names = new Set(this.state.members.map((m) => m.nickname.toLowerCase()));
    if (!names.has(n.toLowerCase())) return n;
    for (let i = 2; i < 100; i++) if (!names.has(`${n}${i}`.toLowerCase())) return `${n}${i}`;
    return `${n}${Math.floor(this.io.random() * 1e4)}`;
  }

  private snapshot(): RoomState {
    this.state.serverTime = this.io.now();
    return JSON.parse(JSON.stringify(this.state));
  }

  private pushState(_extra?: string) {
    this.io.broadcast({ type: 'state', state: this.snapshot() });
  }
}
