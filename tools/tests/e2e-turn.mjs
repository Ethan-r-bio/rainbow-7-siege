#!/usr/bin/env node
/**
 * TURN wiring + Trystero P2P smoke test.
 *
 *   npm run build            # VITE_TRYSTERO=1 + TURN vars, see below
 *   npx vite preview --port 4173 &
 *   npm run test:turn
 *
 * Verifies, in a real browser, the things the school-network failure report could not:
 *   1. a build with VITE_TURN_* inlines them: WindowIceServers has a turn: entry and
 *      diagnostics().turn.configured is true (this is the check that catches "the
 *      code is right but the bundle has no TURN").
 *   2. a build without them reports turn.configured false plus a readable issue.
 *   3. two tabs discover each other through Trystero's public relays and complete a
 *      room handshake — i.e. signaling + mesh work end-to-end from this machine.
 *   4. diagnostics() is JSON-safe and describes the peer it found.
 *
 * It does NOT prove a strict NAT is traversed (that needs a TURN server and two
 * blocked networks); it proves the config that would traverse it is really present
 * in the client, which is what was actually broken.
 */
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const URL = process.env.E2E_URL ?? 'http://localhost:4173/';
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const errors = [];
const open = async () => {
  const p = await browser.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(URL);
  await p.waitForFunction(() => window.r6game?.ready, null, { timeout: 180000 });
  return p;
};
const step = (name) => console.log(`• ${name}`);

/* 1 + 2: TURN config compiled into this bundle */
const A = await open();
step('boot');
const turn = await A.evaluate(() => {
  const d = window.r6net();
  return { configured: d?.turn?.configured, servers: d?.turn?.servers ?? [], issues: d?.issues ?? [], build: d?.build };
});
const EXPECT = process.argv.some((a) => a.startsWith('--expect-turn')) ? 'set' : 'unset';
if (EXPECT === 'set') {
  assert.equal(turn.build, 'trystero', 'is the P2P build');
  assert.equal(turn.configured, true, 'TURN is compiled in: ' + JSON.stringify(turn));
  assert.ok(turn.servers.every((u) => /^turns?:/i.test(u)), 'urls keep their scheme: ' + turn.servers);
  assert.deepEqual(turn.issues, [], 'no TURN complaints when configured: ' + JSON.stringify(turn.issues));
  step(`TURN configured (${turn.servers.join(' ')})`);
} else {
  assert.equal(turn.configured, false, 'no TURN in this build: ' + JSON.stringify(turn));
  assert.ok(turn.issues.some((i) => /STUN-only|not configured|WebSocket transport|no room open/.test(i)), 'says why: ' + JSON.stringify(turn.issues));
  step(`TURN absent as expected — diagnostics says why: ${turn.issues[0]}`);
}

/* 3: two tabs find each other over the public relays and finish the handshake */
if (EXPECT === 'set') {
  const B = await open();
  const code = `R6-${1000 + Math.floor(Math.random() * 8999)}`;
  await A.evaluate((c) => window.r6game.joinRoom('Alpha', c, 'online', false, true), code);
  await openStayAlive(B);
  await B.evaluate((c) => window.r6game.joinRoom('Bravo', c, 'online', false, false), code);
  await B.waitForFunction(() => window.r6game.room?.state?.members?.length >= 2, null, { timeout: 60000 });
  step('two tabs met over public relays (signaling works)');
  const diag = await B.evaluate(() => window.r6net());
  assert.deepEqual(JSON.parse(JSON.stringify(diag)), diag, 'diagnostics is JSON-safe');
  assert.equal(diag.build, 'trystero');
  assert.ok(diag.peers.some((p) => p.isHost), 'guest sees the host peer');
  assert.equal(diag.peers.at(-1)?.state, 'connected', 'ICE paired: ' + JSON.stringify(diag.peers));
  // Trystero keeps spare relays warm and only promotes them when one drops, so a
  // partially-connecting set is normal; at least one must be live for discovery.
  assert.ok(diag.relays.some((r) => r.ready), 'at least one relay socket open: ' + JSON.stringify(diag.relays));
  assert.deepEqual(diag.issues, [], 'no issues while connected: ' + JSON.stringify(diag.issues));
  step(`peer connected via relay set ${JSON.stringify(diag.relays)}`);
}

/* a backgrounded page drops its WebRTC timers; keep the second tab painting */
async function openStayAlive(page) {
  await page.evaluate(() => {
    const keep = () => requestAnimationFrame(keep);
    requestAnimationFrame(keep);
  });
}

assert.deepEqual(errors, []);
step('no page errors');
await browser.close();