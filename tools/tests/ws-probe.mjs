#!/usr/bin/env node
/**
 * Is this room server reachable from here? — the school-wifi check that does not
 * need the game, a GPU, or Playwright.
 *
 *   node tools/tests/ws-probe.mjs --url https://yoursite.pages.dev
 *   node tools/tests/ws-probe.mjs --url ws://localhost:8787 --code R6-123456
 *
 * Exits 0 only if the WebSocket opened, the server answered `welcome` and the
 * protocol version matched. That is the one connection the WebSocket build needs
 * to be playable (lobby, events and snapshot relay all ride on it), so a PASS here
 * on a school network means "this host is not filtered" — the thing TURN cannot tell
 * you, and the reason the P2P build fails where this one does not.
 */
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};

const base = arg('url', 'ws://localhost:8787');
const code = arg('code', `R6-${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`);
// keep in sync with PROTOCOL_VERSION in shared/constants.ts (the server rejects a mismatch)
const VERSION = 6;

const origin = base.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:').replace(/\/$/, '');
const url = /^wss?:\/\//.test(base) && /\/api\/room\//.test(base) ? base : `${origin}/api/room/${code}`;
console.log('connecting', url);

const ws = new WebSocket(url);
let done = false;
const finish = (ok, msg) => {
  if (done) return;
  done = true;
  console.log(ok ? 'PASS: ' : 'FAIL: ', msg);
  ws.close();
  process.exit(ok ? 0 : 1);
};

ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', nickname: 'Probe', isAgent: false, version: VERSION }));
ws.onerror = () => finish(false, 'socket error — host unreachable or blocking WebSocket upgrades');
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.type === 'error') finish(false, m.message);
  if (m.type !== 'welcome') return;
  finish(
    true,
    `room ${m.state.code}, host ${m.state.hostId}, ${m.state.members.length} member(s), ` +
      `${m.state.phase}, selfId ${m.selfId}`
  );
};
setTimeout(() => finish(false, 'no welcome after 8 s — connected, but the Pages Function is not bound to the Durable Object'), 8000);
