# Multiplayer: how it connects, and what breaks on school networks

The repo ships three transports. Only one of them is published: `.github/workflows/deploy.yml`
builds the client **without** `VITE_TRYSTERO`, so the deployed site always uses the Cloudflare
WebSocket room server.

| Build | Transport | Who runs the room | Published? |
|---|---|---|---|
| Cloudflare Pages (`deploy.yml`) | WebSocket to the Durable Object + WebRTC DataChannel fast path | the Worker/Durable Object | **yes** |
| GitHub Pages (`VITE_TRYSTERO=1`) | Trystero P2P mesh, host tab runs the room | **a player's browser tab** | no — retired, cannot connect when both players share a filtered network |
| `dev` / QA (`VITE_QA=1`) | `LocalTransport` (BroadcastChannel between tabs) | the first tab | no |

The Trystero transport is still in `src/net/TrysteroTransport.ts` and still compiles with
`VITE_TRYSTERO=1`; the sections below on signaling relays and TURN are kept because they explain
the failures it produced and because that build remains a manual option.

---

## The WebRTC model, in one paragraph

Two browsers can only find each other if they exchange a handshake over a
**signaling** channel, and only *connect* to each other if WebRTC's **ICE** agent
finds a candidate pair that both sides can reach. Trystero supplies the signaling
over public relays (free, nothing to configure). ICE supplies candidates two ways:
**STUN**, which asks a public server "what IP and port do you see me from" so the
peers can try to reach each other directly — works on most home and mobile
networks — and **TURN**, a relay that forwards packets for peers that cannot reach
each other at all. Direct P2P is the fast path; TURN is the fallback that makes
the ~10–15% of restrictive networks work (strict NATs, corporate firewalls,
university and **school networks** that block most outbound UDP).

Trystero ships STUN by default and has **no TURN by default**. That is deliberate:
free TURN capacity costs money and would be abused. It is the app's job to pass
`turnConfig`, which is what this project's `VITE_TURN_*` variables do.

---

## The symptom of "no TURN configured"

Two peers behind a strict NAT finish the handshake (signaling works, so they
discover each other and see each other in `room.getPeers()` — the lobby *appears*
to work), ICE finds no shared candidate, the connection never opens, and after a
timeout Trystero raises:

```
could not connect to peer <id> after exchanging SDP; configure TURN via turnConfig
or rtcConfig.iceServers
```

Note the second half of that sentence. Trystero tailors the message to the cause:

- `... configure TURN via turnConfig or rtcConfig.iceServers` → **no TURN server was
  in the build at all.** This is a build/config bug.
- `... verify TURN server URLs and credentials` → a TURN server *was* configured but
  unreachable: wrong URL, bad credential, or the port it advertises is blocked.

Reading only the first line and hunting for a code bug wastes hours. The app now
prefixes failures with `ice-failed (turn configured|not configured)` so the two
cases are distinguishable without going back to Trystero's source.

### What was measured, not guessed (2026-12)

The bundle deployed to GitHub Pages contains exactly one TURN server,
`turns:global.relay.metered.ca:443?transport=tcp`. Running
`node tools/tests/turn-probe.mjs --urls "<that url>" --user … --pass …` (it forces
`iceTransportPolicy: 'relay'`, so a `relay` candidate is the only possible pass)
**succeeds from an ordinary network**: the credentials are live and TCP/443 works.
So `peer-connect-failed [ice-failed (turn configured)]` at school is not a stale
secret — it is the school filter refusing that host. Probe before re-issuing
credentials; the probe separates "dead credential" from "blocked host" in 20 seconds.

The same filter explains the asymmetric report where school↔school fails but
school↔home works. Trystero leases **5 of 30** public nostr relays per tab, and in
0.27 that selection is *not* random per tab: `getRelays` shuffles the default pool
with a seed derived from `appId` (`@trystero-p2p/nostr` → `shuffle(defaults,
strToNum(appId))`), so every player lands on the same 5. The filter therefore does
not need to block the pool, only those 5 — and then neither school tab can discover
anything: empty lobby, host sees nobody. A home peer has the same 5 but can reach
them, which is why adding a home machine "fixes" it. Both halves are one root cause:
*depending on third-party hosts the filter may block*. The structural fix is a
first-party WebSocket room (the Cloudflare build), not more TURN.

### Pinning the relays for a network you know (school)

Set `VITE_RELAY_URLS` to relays that actually open there; `relayConfig.redundancy`
is set to the list length, so none is dropped. Probe all of them from the school
device first — paste into the console on the deployed page (30 s, no build needed):

```js
const urls = [ /* add wss:// URLs here, one per line */ ];
await Promise.all(urls.map(u => new Promise(done => {
  const w = new WebSocket(u), t = setTimeout(() => { done([u, 'TIMEOUT']); w.close(); }, 6000);
  w.onopen = () => { clearTimeout(t); done([u, 'OPEN']); w.close(); };
  w.onerror = () => { clearTimeout(t); done([u, 'BLOCKED']); };
}))).then(r => console.table(r.map(([url, status]) => ({ url, status }))));
```

The defaults are listed in `node_modules/@trystero-p2p/nostr/dist/index.mjs`
(`defaultRelayUrls`). The ready-made probe, including the five that `appId` selects
for this game, is `docs/relay-probe.js` — paste the whole file into the console.
Any `OPEN` relay works as a pin. If every relay is `BLOCKED`, the nostr strategy is
dead on that network: set `VITE_SIGNAL=mqtt` and point `VITE_RELAY_URLS` at the
`OPEN` `mqtt:wss://` rows (`broker.emqx.io` / `broker.hivemq.com` /
`test.mosquitto.org`). Both strategies read the same variable, so they must change
together. That swap needs no code change — the strategy is chosen at build time.

---

## Configuring TURN

`src/net/TrysteroTransport.ts` reads three build-time variables:

| Variable | Example | Meaning |
|---|---|---|
| `VITE_TURN_URLS` | `turn:relay.metered.ca:80,turns:relay.metered.ca:443?transport=tcp` | comma-separated TURN URLs |
| `VITE_TURN_USERNAME` | `m0m1n9c46bb60f4c0df1c74` | TURN username |
| `VITE_TURN_PASSWORD` | `9yZRkbzHnM4oA6Eh` | TURN credential |

They are **build-time** values: Vite inlines them into the bundle, so they must be
set for whichever job produces the deployed assets — a stale build, a build from
the wrong branch, or a job that omits them produces a STUN-only binary. See the
"deploying" note below; this is the single most common way this feature silently
fails to ship.

**Where the values come from.** [metered.ca/stun-turn](https://www.metered.ca/stun-turn)
has a free tier: create a TURN server in its dashboard, copy the username
(usually the long API-key-looking string) and the password it shows you, and use
its hostnames. Mix a UDP port with a TCP port when you can — a UDP-only TURN
cannot help a network that blocks UDP, which is exactly the case it exists for.
`turn:` = UDP 3478 by default; `turns:` = TLS on 5349. Cloudflare also offers a
free Realtime TURN tier if you prefer its dashboard.

**Local testing.** Put them in `.env` (git-ignored) and the Vite dev server / a
local `npm run build` will pick them up.

**Deploying.** Only relevant to manual `VITE_TRYSTERO=1` builds now: put them in `.env`
(git-ignored) or in CI secrets, and never in a repository variable — GitHub echoes
variables in build logs, and the value ends up readable in the published bundle either
way (see below). A value in the wrong place makes the build silently STUN-only instead
of failing, which is how the original school outage happened. CI no longer publishes
this build, so there is no guard left to catch it: `node tools/tests/turn-probe.mjs`
proves the config that got compiled in actually works.

`.env.example` documents the variable names; it holds no real values.

### Credentials are public on a static site

This is worth being explicit about: anything inlined into a static bundle can be
read out of it, so the TURN credential is effectively public once published. That
is why free TURN providers exist and why you should watch the quota. The proper
fix for production is to mint short-lived credentials from a small serverless
function (the repo already has a Cloudflare Worker and Pages Functions to hang it
on) and pass them to `joinRoom` at runtime instead of baking them into the build.
Not done here — it is real work for a fan project with a free tier.

---

## The diagnostics the game prints

Multiplayer failures are otherwise indistinguishable from inside the page, so
`RoomClient.diagnostics()` returns one self-contained, `JSON.stringify`-safe blob:

```jsonc
{
  "appId": "r6s-temu", "build": "trystero",
  "turn":  { "configured": false, "servers": [] },      // ← the whole story
  "relays": [ { "ready": false, "url": "wss://relay..." } ],
  "self":  { "peerId": "...", "isHost": false },
  "peers": [ { "id": "...", "isHost": true, "direct": false, "state": "connecting" } ],
  "paths": [ { "id": "...", "path": "webrtc" } ],
  "issues": ["no TURN in this build (VITE_TURN_URLS unset) — running STUN-only, strict NATs cannot connect"]
}
```

It is printed automatically on every disconnect (`console.error('[room] disconnected:', reason, diag)`)
and can be pulled by hand from the console:

```js
// with a room open (also printed automatically on every disconnect)
copy(JSON.stringify(window.r6net(), null, 2));
```

`issues` is the human-readable diagnosis: TURN missing, TURN incomplete,
TURN misconfigured for the usual ports, or peers found but never connected.

Console output that is *not* this repo's bug (public nostr relays, extension noise, the
WebGL sampler mismatch from `Game.setQuality`) is catalogued verbatim in
`docs/CONSOLE_ERRORS.md` — check that file before diagnosing from a screenshot.

### Collecting data on a network that is known-bad

At the school, on school wifi, in the browser console:

```js
const d = window.r6?.room?.diagnostics?.();   // undefined until you join a room
copy(JSON.stringify(d, null, 2));
```

That returns the whole failure picture in one paste — the TURN config that was
actually compiled in, whether Trystero's signaling relays were reachable from that
network, the ICE state of each peer, and the verdict in `issues`. It works for
the host and for a guest, since both run the same code. A guest's copy is the
more valuable one: it shows what the host's build got wrong.

Useful readings:

- `turn.configured: false` → the build has no TURN. Fix the build/secrets, not the code.
- `turn.configured: true` but `relays: [{ready:false}]` → the network is blocking
  the signaling relays themselves, which is a Wi-Fi login-page / captive-portal
  problem, not a WebRTC one. Try again after accepting the network's login page.
- `turn.configured: true`, relays ready, peers found, none connected → TURN is
  configured but unreachable; check the URL scheme and port. Prefer TCP/TLS.
- `peers: []` plus a `no host answered` style timeout → the room code was wrong,
  the host had already left, or the host's tab was backgrounded.

---

## Making it work at school: run the WebSocket build

If both players are on the filtered network, the P2P build is the wrong tool: it needs
a third-party signaling host *and* a reachable TURN server, and both are exactly what a
school filter blocks (see the measured note above). The WebSocket build needs **one**
outbound connection — `wss://<your-site>/api/room/R6-XXXXXX` — and carries lobby state,
game events and the 20 Hz snapshot relay over it. No TURN, no relays, no UDP.

```bash
npx wrangler login
npx wrangler pages project create r6s-temu --production-branch main   # once, avoids an interactive prompt
npm run deploy                                                       # build + Durable Object worker + Pages
```

`npm run deploy` publishes an origin-less build, so the client dials same-origin
(`RoomClient`, `location.host`) and the Pages Function forwards to the DO named by the
room code. CI can deploy instead with `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
secrets; the workflow skips the deploy with a notice when they are absent.

### One-time setup (either path, then it stays up on its own)

Nothing runs on the developer's machine afterwards — the site is static files on the
Pages CDN plus the Durable Object on Cloudflare's edge, exactly like GitHub Pages but
with a stateful room server. Only *deploying* needs the PC or a CI runner.

1. Create a free Cloudflare account and verify the email.
2. Copy the **Account ID** from Workers & Pages → Account details (right-hand panel).
3. Create an API token at My Profile → API Tokens → Create Token, with account
   permissions **Workers Scripts: Edit** and **Cloudflare Pages: Edit**. Copy it once —
   the dashboard never shows it again.
4. In the GitHub repo: Settings → Secrets and variables → Actions → New repository
   secret, and add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
5. Push to `main` (or run the "Build · Test · Deploy" workflow manually). It deploys
   `r6s-temu-matchmaker` first, then creates the `r6s-temu` Pages project and uploads
   `dist`. The URL is printed in the deploy step (`Deployment complete! …`); the
   `<hash>.<project>.pages.dev` it prints is the alias for **that** deployment and changes
   on every push — share the production URL (`https://r6s-temu.pages.dev`) instead.
6. Optional: if a GitHub Pages deployment from the retired P2P build is still live, unpublish
   it (Settings → Pages) — it is the only place a TURN credential was ever published.

**Free-plan arithmetic worth knowing before a whole afternoon of school play.** Workers
Free allows 100,000 Durable Object requests and 13,000 GB-s of DO duration per day. The
room DO calls `server.accept()` without the WebSocket Hibernation API, so an open room
bills duration for the entire time someone is connected (~11,000 GB-s for one room open
24 h — near the cap), and each client's 20 Hz snapshot relay arrives as WebSocket
messages (billed at a 20:1 ratio, so sustained two-player play lands in the same order
of magnitude as the request cap). Fine for matches; a room left connected all day is
not. Workers Paid ($5/mo) removes the daily cliff. If the numbers ever bite, the fixes
are hibernation and a lower relay rate — neither is implemented.

### Measured on school wifi, 2026-12-12 (P2P build)

After pinning `VITE_RELAY_URLS` to relays that open there, discovery is fixed: ten
relays report `ready: true` and both tabs find each other (the log names the peer id
after SDP exchange). The remaining failure is ICE — `could not connect to peer … after
exchanging SDP [ice-failed (turn configured)]` — which means no direct path exists
(school wifi client/AP isolation stops LAN traffic between two devices) and the only
compiled TURN server was `turn:global.relay.metered.ca:80?transport=tcp`: a UDP-scheme
URL on port 80, with no `turns:`/443 entry at all. A filter that permits 443 and blocks
80 therefore guarantees this exact log. Put a `turns:…:443?transport=tcp` URL in
`VITE_TURN_URLS` and prove the allocation with `docs/turn-probe-console.js` before
blaming anything else.

Verify in this order, before blaming the school:

```bash
curl https://<your-site>.pages.dev/api/health
node tools/tests/ws-probe.mjs --url https://<your-site>.pages.dev   # PASS = host not filtered
```

Then join from the school devices. Expect `peerPaths()` to say `ws-relay` and the ICE
warnings to keep appearing: the DataChannel is only an optimisation now. If `ws-probe`
passes at school the match works; if it fails there while passing at home, the school is
filtering that hostname too, and the escape hatch is a custom domain on the same Pages
project rather than more WebRTC config.

## What is *not* fixed by TURN

- **Peer counts.** The P2P build is a full mesh: every peer connects to every
  other peer. It suits a squad; past ~6–8 peers the host tab starts to sweat.
  The `LocalTransport` QA build is for same-machine testing.
- **Host departure.** In the Trystero build the host is a player's tab. Closing it
  ends the room for everyone; guests get `the host left the room` and are dropped.
- **Playability.** Everything else (rules, destruction, hitboxes) is shared with
  the server-backed build and is unaffected by transport choice.