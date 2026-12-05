import { joinRoom, type MessageAction, type Room } from 'trystero';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.ts';
import { RoomLogic, type RoomIO } from '../../shared/roomLogic.ts';
import type { Transport } from './Transport.ts';

/** Trystero app namespace: rooms are `appId + roomId`, so other apps can't collide. */
const APP_ID = 'r6s-temu';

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
  private pendingPeers = new Set<string>();
  private gotServer = false;
  private closed = false;

  constructor(private code: string, private isHost: boolean) {
    this.room = joinRoom({ appId: APP_ID }, code);
    // makeAction's conditional generic rejects our discriminated unions; the namespace is still type-checked
    const makeAction = this.room.makeAction as unknown as <T>(ns: string) => MessageAction<T>;
    this.toHost = makeAction<ClientMessage>('c2s');
    this.toPeers = makeAction<ServerMessage>('s2c');

    this.toPeers.onMessage((msg) => { this.gotServer = true; this.onMessage(msg); });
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
      this.pendingPeers.delete(ctx.peerId);
      this.logic?.onDisconnect(ctx.peerId);
    });
    this.room.onError((e) => this.fail(e.message || 'trystero: relay connection failed'));
    // no host yet: the room code exists on relays but nobody is running RoomLogic
    if (!this.isHost) window.setTimeout(() => {
      if (!this.gotServer) this.fail('no host answered yet — check the code and press Join again');
    }, 20000);
    void this.start();
  }

  private fail(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.onClose(reason);
  }

  private async start() {
    const self = await this.room.getSelf();
    this.selfPeer = self.peerId;
    if (this.isHost) {
      this.logic = new RoomLogic(this.code, this.io());
      this.logic.onConnect(this.selfPeer);
      for (const id of this.pendingPeers) this.logic.onConnect(id);
      this.pendingPeers.clear();
    }
    this.onOpen();
  }

  private io(): RoomIO {
    return {
      send: (conn, msg) => {
        if (conn === this.selfPeer) this.onMessage(msg);
        else void this.toPeers.send(msg, { target: conn });
      },
      broadcast: (msg, except) => {
        if (except !== this.selfPeer) this.onMessage(msg);
        for (const id of Object.keys(this.room.getPeers())) {
          if (id !== except) void this.toPeers.send(msg, { target: id });
        }
      },
      now: () => Date.now(),
      setTimer: (ms, fn) => window.setTimeout(fn, ms),
      clearTimer: (h) => window.clearTimeout(h as number),
      random: () => Math.random(),
    };
  }

  send(msg: ClientMessage) {
    if (this.isHost) this.logic?.onMessage(this.selfPeer, msg);
    else void this.toHost.send(msg);
  }

  close() {
    this.closed = true;
    void this.room.leave().catch(() => {});
  }
}
