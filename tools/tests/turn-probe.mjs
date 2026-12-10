#!/usr/bin/env node
/**
 * Does this TURN server actually work from here?
 *
 *   node tools/tests/turn-probe.mjs --urls "turns:host:443?transport=tcp" --user U --pass P
 *
 * Forces `iceTransportPolicy: 'relay'`, so the ONLY possible result is a relay
 * candidate: a candidate means the TURN allocation was granted (credentials valid,
 * port reachable); no candidate means it was not, whatever the app logs say.
 * This is the check `peer-connect-failed` cannot make — it cannot tell a dead
 * credential from a blocked port, and the game only ever reports "ice-failed".
 */
import { chromium } from 'playwright';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const urls = (arg('urls') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const username = arg('user');
const credential = arg('pass');
const timeoutMs = Number(arg('timeout', '20000'));

if (!urls.length) {
  console.error('usage: node tools/tests/turn-probe.mjs --urls turn:...[,turn:...] --user U --pass P');
  process.exit(2);
}

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage();
await page.goto('about:blank');

const result = await page.evaluate(
  async ({ iceServers, timeoutMs }) => {
    const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
    pc.createDataChannel('probe');
    const candidates = [];
    const done = new Promise((resolve) => {
      const finish = (why) => resolve(why);
      pc.onicecandidate = (e) => {
        if (e.candidate) candidates.push({ type: e.candidate.type, proto: e.candidate.protocol, addr: e.candidate.address, port: e.candidate.port });
        else finish('gathering-complete');
      };
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') finish('complete');
      };
      setTimeout(() => finish('timeout'), timeoutMs);
    });
    await pc.setLocalDescription(await pc.createOffer());
    const why = await done;
    pc.close();
    return { why, candidates };
  },
  { iceServers: [{ urls, username, credential }], timeoutMs }
);

await browser.close();
const relay = result.candidates.filter((c) => c.type === 'relay');
console.log(JSON.stringify({ urls, ...result, relays: relay }, null, 2));
console.log(relay.length ? 'PASS: TURN granted an allocation from this network' : 'FAIL: no relay candidate — credentials dead, or the port/protocol is blocked here');
process.exit(relay.length ? 0 : 1);
