import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Room } from 'trystero';
import { TrysteroTransport } from '../../src/net/TrysteroTransport.ts';

interface Sent { ns: string; data: unknown; target?: string | string[] | null }

/** Minimal Trystero room: records sends and lets the test inject peer messages. */
function fakeRoom(selfPeer = 'peer-self') {
  const sent: Sent[] = [];
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const peers: Record<string, unknown> = {};
  let leaves = 0;
  const room = {
    makeAction: (ns: string) => ({
      send: async (data: unknown, options?: { target?: string | string[] | null }) => {
        sent.push({ ns, data, target: options?.target });
      },
      onMessage: (handler: (...args: never[]) => unknown) => { handlers.set(ns, handler); return () => {}; },
    }),
    getSelf: async () => ({ peerId: selfPeer }),
    getPeers: () => peers,
    leave: async () => { leaves++; },
    onPeerJoin: () => () => {},
    onPeerLeave: (handler: (...args: never[]) => unknown) => { handlers.set('leave', handler); return () => {}; },
    onError: () => () => {},
  } as unknown as Room;
  return { room, sent, handlers, peers, leaveCount: () => leaves };
}

test('a guest targets its messages at the host once it knows who it is', async () => {
  const f = fakeRoom('guest');
  const t = new TrysteroTransport('R6-1234', false, f.room);
  await Promise.resolve(); // getSelf
  f.handlers.get('s2c')!({ type: 'welcome', selfId: 'host', state: { hostId: 'host' }, log: [] }, { peerId: 'host' });
  t.send({ type: 'ping', t: 1 });
  const last = f.sent.at(-1)!;
  assert.equal(last.ns, 'c2s');
  assert.equal(last.target, 'host', 'not broadcast to every peer');
  t.close();
});

test('a guest closes the room when the host peer leaves', async () => {
  const f = fakeRoom('guest');
  const t = new TrysteroTransport('R6-1234', false, f.room);
  let reason = '';
  t.onClose = (r) => { reason = r; };
  await Promise.resolve();
  f.handlers.get('s2c')!({ type: 'state', state: { hostId: 'host' } }, { peerId: 'host' });
  f.handlers.get('leave')!({ peerId: 'host' });
  assert.match(reason, /host left/);
  assert.equal(f.leaveCount(), 1);
});

test('the host heartbeats room state to its peers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fakeRoom('host');
  f.peers.other = {};
  const tr = new TrysteroTransport('R6-1234', true, f.room);
  await Promise.resolve();
  t.mock.timers.tick(2000);
  const state = f.sent.find((s) => s.ns === 's2c' && (s.data as { type: string }).type === 'state');
  assert.ok(state, 'a state message went out');
  assert.equal(state!.target, 'other');
  tr.close();
});

test('closing clears the guest watchdog / join timers and leaves the room', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const f = fakeRoom('guest');
  let closed = 0;
  const tr = new TrysteroTransport('R6-1234', false, f.room);
  tr.onClose = () => { closed++; };
  await Promise.resolve();
  tr.close();
  t.mock.timers.tick(60_000);
  assert.equal(closed, 0, 'no stale join timeout after close');
  assert.equal(f.leaveCount(), 1);
});
