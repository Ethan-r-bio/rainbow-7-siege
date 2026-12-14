import * as nostr from 'trystero';
import * as mqtt from '@trystero-p2p/mqtt';
import type { MessageAction, Room } from 'trystero';
import type { ActorSnapshot, ClientMessage, FastEvent, ServerMessage } from '../../shared/protocol.ts';
import { RoomLogic, type RoomIO } from '../../shared/roomLogic.ts';
import type { NetDiagnostics, Transport } from './Transport.ts';

/** Trystero app namespace: rooms are `appId + roomId`, so other apps can't collide. */
const APP_ID = 'r6s-temu';

/** host pushes room state this often; a guest that hears nothing for HOST_STALE_MS ends the room */
const HOST_HEARTBEAT_MS = 2000;
const HOST_STALE_MS = 15000;
const JOIN_TIMEOUT_MS = 20000;

/**
 * TURN configuration from build-time env vars (injected by Vite).
 *
 * Only the manual `VITE_TRYSTERO=1` build uses this. CI no longer publishes that
 * build — it needed a third-party signaling host and a reachable TURN server, both
 * of which a school filter blocks, so the deployed site is the WebSocket one.
 * If this build is made anyway, set VITE_TURN_URLS / VITE_TURN_USERNAME /
 * VITE_TURN_PASSWORD: a build without them silently produces STUN-only output that
 * cannot traverse strict NATs (two peers exchange SDP, gather no shared candidates
 * and disconnect).
 *
 * See docs/MULTIPLAYER.md for the values and where to get them, and
 * tools/tests/turn-probe.mjs to prove the compiled config actually allocates.
 */
// import.meta.env exists in Vite (browser/build) but not in Node.js test runner
// Use type assertion to satisfy TypeScript for custom VITE_* vars
const env = (typeof import.meta !== 'undefined' && import.meta.env) as
  | { VITE_TURN_URLS?: string; VITE_TURN_USERNAME?: string; VITE_TURN_PASSWORD?: string; VITE_RELAY_URLS?: string; VITE_SIGNAL?: string }
  | undefined;

/**
 * Signalling relays, pinned at build time.
 *
 * Trystero's default pool is shuffled with a seed derived from `appId`, so every
 * tab lands on the same 5 relays — the school does not need to block many, only
 * those 5. Pin the ones that open there instead of hoping the default set works.
 * Redundancy = list length, so nothing is silently dropped.
 */
const RELAY_URLS = (env?.VITE_RELAY_URLS?.split(',') ?? []).map((s) => s.trim()).filter(Boolean);

/**
 * Signalling strategy: `nostr` (default, public relay pool) or `mqtt` (a few brokers).
 * Both read the same `relayConfig`, so `VITE_RELAY_URLS` changes meaning with it.
 * The import is static, so the choice is fixed at build time — except `?signal=mqtt`,
 * which lets one deployed build try the other host without a rebuild (a school visit
 * costs more than a query parameter).
 */
const urlSignal = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('signal') : null;
const useMqtt = env?.VITE_SIGNAL === 'mqtt' || urlSignal === 'mqtt';
/** a nostr pin list sent to MQTT brokers is meaningless, so the URL override drops it */
const relayConfig = RELAY_URLS.length && !(urlSignal === 'mqtt' && env?.VITE_SIGNAL !== 'mqtt')
  ? { urls: RELAY_URLS, redundancy: RELAY_URLS.length }
  : undefined;

const signal = (useMqtt ? mqtt : nostr) as unknown as typeof nostr;
const joinRoom = signal.joinRoom;
const getRelaySockets = signal.getRelaySockets;

const TURN_URLS = (env?.VITE_TURN_URLS?.split(',') ?? []).map((s) => s.trim()).filter(Boolean);
const TURN_USERNAME = env?.VITE_TURN_USERNAME;
const TURN_CREDENTIAL = env?.VITE_TURN_PASSWORD;
/** Vite statically substitutes these, so nothing that reads them can be tree-shaken away. */
const TURN_WIRED = typeof env !== 'undefined' && 'VITE_TURN_URLS' in env;

const turnConfig = TURN_URLS.length && TURN_USERNAME && TURN_CREDENTIAL ? [{
  urls: TURN_URLS,
  username: TURN_USERNAME,
  credential: TURN_CREDENTIAL
}] : undefined;

/** Non-credential view of turnConfig, safe to log. */
const turnSummary = () => ({
  configured: !!turnConfig,
  servers: TURN_URLS
});

/**
 * TURN config as compiled into this bundle — queryable before a room is open, since
 * it is a build-time constant (window.r6net() uses it as the no-room fallback).
 */
export const turnStatus = () => turnSummary();

/**
 * Serverless transport for a static build (retired; built only with VITE_TRYSTERO=1).
 *
 * Peers find each other over Trystero's public signaling relays and then talk
 * over direct WebRTC channels. The room creator's tab hosts the same RoomLogic
 * the Durable Object runs; everyone else is a client of it. No server, no /api.
 *
 * Caveat: the host is a player's tab. If it closes, the room ends.
 */
export class TrysteroTransport implements Transport {
  readonly kind = 'trystero' as const;
  onMessage: (msg: ServerMessage) => void = () => {};
  onClose: (reason: string) => void = () => {};
  onOpen: () => void = () => {};

  private room: Room;
  private toHost: MessageAction<ClientMessage>;
  private toPeers: MessageAction<ServerMessage>;
  private logic: RoomLogic | null = null;
  private selfPeer = '';
  /** the host's Trystero peer id (= its RoomState.hostId); guests target it instead of broadcasting */
  private hostPeer = '';
  private pendingPeers = new Set<string>();
  private gotServer = false;
  private lastServerHeard = 0;
  private closed = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private handshake: ReturnType<typeof setTimeout> | undefined;

  /** `room` is a test seam; production joins over the public relays. */
  constructor(private code: string, private isHost: boolean, room?: Room) {
    this.room = room ?? joinRoom(
      {
        appId: APP_ID,
        relayConfig,
        turnConfig
      },
      code
    );

    // makeAction's conditional generic rejects our discriminated unions; the namespace is still type-checked
    const makeAction = this.room.makeAction as unknown as <T>(ns: string) => MessageAction<T>;
    this.toHost = makeAction<ClientMessage>('c2s');
    this.toPeers = makeAction<ServerMessage>('s2c');

    this.toPeers.onMessage((msg, ctx) => {
      // peer snapshots travel directly over Trystero's mesh and may come from anyone
      if (msg.type === 'relay') {
        this.onMessage(msg);
        return;
      }
      // room state/events are only authoritative from the host
      if (this.isHost || (this.hostPeer && ctx.peerId !== this.hostPeer)) return;
      if (!this.hostPeer) this.hostPeer = ctx.peerId;
      this.gotServer = true;
      this.lastServerHeard = Date.now();
      clearTimeout(this.handshake);
      this.onMessage(msg);
    });

    this.toHost.onMessage((msg, ctx) => {
      if (!this.logic) return;
      this.logic.onConnect(ctx.peerId);
      this.logic.onMessage(ctx.peerId, msg);
    });

    this.room.onPeerJoin((ctx) => {
      if (!this.isHost) return;
      if (this.logic) this.logic.onConnect(ctx.peerId);
      else this.pendingPeers.add(ctx.peerId);
    }, { replay: true });

    this.room.onPeerLeave((ctx) => {
      if (!this.isHost && ctx.peerId === this.hostPeer) {
        this.fail('the host left the room');
        return;
      }
      this.pendingPeers.delete(ctx.peerId);
      this.logic?.onDisconnect(ctx.peerId);
    });

    this.room.onError((e) => {
      // Trystero reports ICE/SDP failures here with `code: 'peer-connect-failed'` and
      // `turnConfigured` — the single signal that separates "no TURN configured" from
      // "TURN configured but the server is unreachable". Surface it, then fail.
      const code = (e as unknown as { code?: string; turnConfigured?: boolean }).code;
      const detail = [code === 'peer-connect-failed' ? `ice-failed (turn ${(e as unknown as { turnConfigured?: boolean }).turnConfigured ? 'configured' : 'not configured'})` : code].filter(Boolean).join('');
      console.error('[turn] room error', e, { diag: this.safeDiag() });
      this.fail(detail ? `${e.message || 'trystero error'} [${detail}]` : (e.message || 'trystero: relay connection failed'));
    });

    if (!this.isHost) {
      // a frozen/backgrounded host tab stops answering too, not only a clean close
      this.watchdog = setInterval(() => {
        if (this.gotServer && Date.now() - this.lastServerHeard > HOST_STALE_MS) this.fail('the host stopped responding');
      }, HOST_HEARTBEAT_MS);

      this.handshake = setTimeout(() => {
        if (!this.gotServer) this.fail('no host answered yet — check the code and press Join again');
      }, JOIN_TIMEOUT_MS);
    }

    void this.start();
  }

  private fail(reason: string) {
    if (this.closed) return;
    console.error('[turn] room ended:', reason, this.safeDiag());
    this.closed = true;
    this.teardown();
    this.onClose(reason);
  }

  private teardown() {
    clearTimeout(this.handshake);
    clearInterval(this.watchdog);
    clearInterval(this.heartbeat);
    this.handshake = this.watchdog = this.heartbeat = undefined;
    void this.room.leave().catch(() => {});
  }

  private async start() {
    const self = await this.room.getSelf();
    if (this.closed) return;
    this.selfPeer = self.peerId;

    if (this.isHost) {
      this.logic = new RoomLogic(this.code, this.io());
      this.logic.onConnect(this.selfPeer);
      for (const id of this.pendingPeers) this.logic.onConnect(id);
      this.pendingPeers.clear();
      this.hostPeer = this.selfPeer;
      this.heartbeat = setInterval(() => this.logic?.heartbeat(), HOST_HEARTBEAT_MS);
    }

    this.onOpen();
  }

  private io(): RoomIO {
    return {
      send: (conn, msg) => {
        if (conn === this.selfPeer) this.onMessage(msg);
        else void this.toPeers.send(msg, { target: conn }).catch(() => {});
      },
      broadcast: (msg, except) => {
        if (except !== this.selfPeer) this.onMessage(msg);
        for (const id of Object.keys(this.room.getPeers())) {
          if (id !== except) void this.toPeers.send(msg, { target: id }).catch(() => {});
        }
      },
      now: () => Date.now(),
      setTimer: (ms, fn) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      random: () => Math.random(),
    };
  }

  send(msg: ClientMessage) {
    if (this.isHost) {
      this.logic?.onMessage(this.selfPeer, msg);
      return;
    }
    // before the first state arrives the host's peer id is unknown: broadcast once (only the host acts on c2s)
    const target = this.hostPeer ? { target: this.hostPeer } : undefined;
    void this.toHost.send(msg, target).catch(() => {});
  }

  /** 20 Hz actor snapshots straight over Trystero's own mesh (no host relay, no second RTCPeerConnection). */
  sendSnapshots(snaps: ActorSnapshot[], fast?: FastEvent[]) {
    if (!this.selfPeer) return;
    const msg: ServerMessage = { type: 'relay', from: this.selfPeer, snaps, fast };
    for (const id of Object.keys(this.room.getPeers())) void this.toPeers.send(msg, { target: id }).catch(() => {});
  }

  peerPaths(): { id: string; path: 'webrtc' | 'ws-relay' }[] {
    return Object.keys(this.room.getPeers()).map((id) => ({ id, path: 'webrtc' as const }));
  }

  /** Full network snapshot; `RoomClient.diagnostics()` is the public entry point. */
  diagnostics(): NetDiagnostics {
    const peers = Object.entries(this.room.getPeers()).map(([id, p]) => ({
      id,
      isHost: id === this.hostPeer,
      direct: p.direct ?? true,
      state: p.connection?.connectionState,
      ice: p.connection?.iceConnectionState,
    }));
    const issues: string[] = [];
    if (!turnConfig) issues.push(
      TURN_WIRED
        ? 'TURN vars are set in the build but incomplete (need VITE_TURN_URLS, VITE_TURN_USERNAME and VITE_TURN_PASSWORD) — running STUN-only, strict NATs cannot connect'
        : 'no TURN in this build (VITE_TURN_URLS unset) — running STUN-only, strict NATs cannot connect'
    );
    // A UDP-only TURN set cannot help the network class it exists for (one that blocks
    // UDP); TURN over TCP/TLS is what gets through a stateful school firewall.
    const isTcp = (u: string) => /^turns:/i.test(u) || /transport=tcp/i.test(u);
    if (TURN_URLS.length && !TURN_URLS.some(isTcp)) issues.push('all TURN urls are UDP — a network that blocks UDP (typical for school/corporate wifi) needs a TURN url with `turns:` or `?transport=tcp`');
    // A `turn:` url with ?transport=tcp is still plain port 80: a filter that permits
    // only 443 (and the school one does) cannot allocate from it. `turns:` is the escape.
    if (TURN_URLS.length && !TURN_URLS.some((u) => /^turns:/i.test(u))) issues.push('no turns: url (TLS on 443) — a network that only allows 443 cannot allocate a relay');
    const open = peers.filter((p) => p.state === 'connected').length;
    if (peers.length && !open) issues.push('peers found but none connected — ICE gathered no shared candidates (strict NAT, or UDP 3478 blocked)');

    return {
      appId: APP_ID,
      build: 'trystero',
      turn: turnSummary(),
      relays: this.safeDiag(),
      self: { peerId: this.selfPeer, isHost: this.isHost },
      peers,
      paths: peers.map(({ id }) => ({ id, path: 'webrtc' as const })),
      issues,
    };
  }

  /** Trystero's own relay sockets, as plain data. Never throws: diagnostics must be safe to call. */
  private safeDiag(): { ready: boolean; url?: string; detail?: string }[] {
    try {
      const sockets = getRelaySockets() as unknown as Record<string, { readyState?: number; url?: string }>;
      return Object.entries(sockets).map(([key, s]) => ({
        ready: s?.readyState === 1,
        url: s?.url || undefined,
        detail: key,
      }));
    } catch (err) { return [{ ready: false, detail: String(err) }]; }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.teardown();
  }
}