# Multiplayer: how it connects, and what breaks on school networks

The repo ships three ways to play together. `npm run build` + `.github/workflows/pages.yml`
pick which one the deployed site uses.

| Build | Transport | Who runs the room | Needs a server? |
|---|---|---|---|
| Cloudflare Pages (`deploy.yml`) | WebSocket to the Durable Object + WebRTC DataChannel mesh | the Worker/Durable Object | yes (Worker + Pages Function) |
| GitHub Pages (`pages.yml`) | Trystero P2P mesh, host tab runs the room | **a player's browser tab** | no |
| `dev` / QA (`VITE_QA=1`) | `LocalTransport` (BroadcastChannel between tabs) | the first tab | no |

The GitHub Pages build is the one that runs anywhere with no infra, and it is the one
that fails on restricted networks, because it is pure peer-to-peer.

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

**Deploying.** They must be set as GitHub Actions **secrets or variables** under
Settings → Secrets and variables → Actions, so `pages.yml` can pass them into the
build. The workflow accepts either (`secrets.X || vars.X`), but use the **Secrets**
tab: GitHub masks secrets in logs and prints repository variables in full.

A note on *where* you look for them, because it matters: if the value is set as a
Variable while the workflow reads `secrets.X`, the expression is empty and the build
still **succeeds** — it just silently produces the STUN-only bundle this whole
document is about. That exact silent failure is how the outage this repo already
lived through happened. `pages.yml` now refuses to deploy a main-branch build that
has no `VITE_TURN_URLS`, and says why.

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

## What is *not* fixed by TURN

- **Peer counts.** The P2P build is a full mesh: every peer connects to every
  other peer. It suits a squad; past ~6–8 peers the host tab starts to sweat.
  The `LocalTransport` QA build is for same-machine testing.
- **Host departure.** In the Trystero build the host is a player's tab. Closing it
  ends the room for everyone; guests get `the host left the room` and are dropped.
- **Playability.** Everything else (rules, destruction, hitboxes) is shared with
  the server-backed build and is unaffected by transport choice.