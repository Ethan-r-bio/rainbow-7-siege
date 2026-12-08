import { joinRoom, type MessageAction, type Room } from 'trystero';
import type { ActorSnapshot, ClientMessage, FastEvent, ServerMessage } from '../../shared/protocol.ts';
import { RoomLogic, type RoomIO } from '../../shared/roomLogic.ts';
import type { Transport } from './Transport.ts';

/** Trystero app namespace: rooms are `appId + roomId`, so other apps can't collide. */
const APP_ID = 'r6s-temu';

/** host pushes room state this often; a guest that hears nothing for HOST_STALE_MS ends the room */
const HOST_HEARTBEAT_MS = 2000;
const HOST_STALE_MS = 15000;
const JOIN_TIMEOUT_MS = 20000;

/** TURN configuration from build-time env vars (injected by Vite) */
// import.meta.env exists in Vite (browser/build) but not in Node.js test runner
// Use type assertion to satisfy TypeScript for custom VITE_* vars
const env = (typeof import.meta !== 'undefined' && import.meta.env) as
  | { VITE_TURN_URLS?: string; VITE_TURN_USERNAME?: string; VITE_TURN_PASSWORD?: string }
  | undefined;

const TURN_URLS = env?.VITE_TURN_URLS?.split(',') ?? [];
const TURN_USERNAME = env?.VITE_TURN_USERNAME;
const TURN_CREDENTIAL = env?.VITE_TURN_PASSWORD;

const turnConfig = TURN_URLS.length && TURN_USERNAME && TURN_CREDENTIAL ? [{
  urls: TURN_URLS,
  username: TURN_USERNAME,
  credential: TURN_CREDENTIAL
}] : undefined;

/**
 * Serverless transport for a static build (GitHub Pages).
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

    this.room.onError((e) => this.fail(e.message || 'trystero: relay connection failed'));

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

  close() {
    if (this.closed) return;
    this.closed = true;
    this.teardown();
  }
}