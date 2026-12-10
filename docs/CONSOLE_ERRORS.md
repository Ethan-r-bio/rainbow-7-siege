# Reading the console on the retired GitHub Pages build

> Historical record. The screenshots analysed here came from the Trystero build on
> `ethan-r-bio.github.io`, which CI no longer publishes: school wifi needed a first-party
> WebSocket room instead (see `docs/MULTIPLAYER.md`, "Making it work at school"). The
> TURN failure described in §3 is also why the `VITE_TURN_*` credential had to be rotated.
> Keep this file for what each line means if that build is ever run again.

The screenshots behind this file are from `ethan-r-bio.github.io/rainbow-7-siege/`, i.e. the
**Trystero build** (`VITE_TRYSTERO=1`, see `src/net/TrysteroTransport.ts`), with ~174 errors in
the console and *one* real failure buried in them. This document exists so the next agent does
not chase the noise.

Everything below is grouped by the exact text that appears in the console. Grep for the text,
not for the concept.

---

## 1. `WebSocket connection to 'wss://nostr-pub.wellorder.net/' failed`

**What it is.** Trystero's signaling. It is not this repo's code: `trystero` re-exports the
`@trystero-p2p/nostr` strategy, whose default relay list is thirty public nostr relays
(`node_modules/@trystero-p2p/nostr/dist/index.mjs`, `defaultRelayUrls`). `joinRoom` leases
**five** of them at random (`defaultRedundancy = 5`) and talks nostr over raw WebSockets.
`nostr-pub.wellorder.net` and `nostr.chaima.info` are two of those five.

**Is it our bug?** Almost never. A browser cannot stop a public relay from being down, rate
limiting, or blocked by the local network. These lines are `console.error` from the browser's
own WebSocket implementation, emitted once per attempt, and Trystero retries with backoff.

**When it matters.** Only when *all* leased relays fail, because then peers cannot discover each
other. The symptom after that is not the WebSocket error, it is the transport's own timeout:
`no host answered yet — check the code and press Join again` (`JOIN_TIMEOUT_MS = 20000` in
`TrysteroTransport`). If the room *did* find peers (a `peer-connect-failed` follows, which is
only possible after SDP was exchanged), signaling worked and this section is noise.

**What we could actually change (not done).** Nothing useful in this repo short of choosing a
different Trystero strategy or shipping our own relay — both out of scope for a fan project on
GitHub Pages. Do not "fix" these lines by suppressing console output.

---

## 2. `[Trystero:] relay failure from wss://relay.wavlake.com/ - blocked: this relay does not carry short-lived events of this kind`

**What it is.** A nostr relay refusing our ephemeral signal events, with the rejection reason
prefixed `blocked:`. In Trystero's nostr strategy any rejection matching
`/^(blocked|restricted|auth-required|pow):/` is *terminal*: the socket is retired and evicted
(`retireRelay` → `relayManager.evict`), and the warning is printed. It is not a network failure,
so it will never recover in this session.

**Is it our bug?** No. It is relay policy on a public relay that happens to be in Trystero's
default pool, and Trystero re-leases another relay on the next join. One `blocked:` line does
not break a room; five would, and the resulting symptom is again `no host answered yet`.

**Related consequence, and this is worth remembering:** because retired relays are evicted from
the relay pool, a diagnostics dump taken *after* a failure can legitimately contain
`"relays": []`. `getRelaySockets()` (used by `TrysteroTransport.safeDiag()`) reports only
currently pooled, non-closed sockets. An empty array therefore means "no relay socket was alive
at the moment we printed", **not** "no relays were configured" and not "relays were healthy".

---

## 3. The real failure: `[turn] room error` → `[turn] room ended` → `[room] disconnected`

In the screenshots this is the one thing that actually broke a game:

```
[turn] room error {code: 'peer-connect-failed', peerId: '5XUF…', turnConfigured: true,
  message: 'could not connect to peer 5XUF… after exchanging SDP; verify TURN server URLs and credentials'}
[turn] room ended: could not connect to peer 5XUF… after exchanging SDP; verify TURN server
  URLs and credentials [ice-failed (turn configured)]
[room] disconnected: … [ice-failed (turn configured)]
```

Read it in this order, it is designed that way:

1. `turnConfigured: true` and `[ice-failed (turn configured)]` — a TURN server **was compiled
   into this bundle**. So the usual outage (VITE_TURN_* missing from the deploy job, see
   `docs/MULTIPLAYER.md`) did **not** happen here. Do not go looking for missing secrets.
2. The message says `verify TURN server URLs and credentials`, which is Trystero's wording for
   "TURN exists but did not produce a usable candidate pair". The candidate causes, in order of
   likelihood on a school/corporate network:
   - the TURN URL set is UDP-only (`turn:` on 3478) and the network drops UDP. `diagnostics()`
     already flags this as `all TURN urls are UDP …`. The fix is a build URL with
     `turns:` or `?transport=tcp`, not a code change;
   - the credential is wrong, rotated, or the free tier quota is exhausted — TURN rejects the
     allocation and ICE ends with exactly this message;
   - the advertised port is blocked even over TCP.
3. `[ice-failed (turn configured)]` is our own tag, added in the `onError` handler in
   `TrysteroTransport`'s constructor, to separate this case from `turn not configured` without
   reading Trystero's source.

**Why the three lines together are one failure.** `onError` logs `[turn] room error` *and*
calls `fail()`; `fail()` logs `[turn] room ended` and then calls `onClose`, which `RoomClient`
logs as `[room] disconnected`. One ICE failure, three logs. Nothing is being reported twice by
a bug — the repetition is the intended escalation path.

**Diagnostics caveat.** Both blobs in the screenshots show `"relays": Array(0)`, and the peers
array shows the peer that never connected. Per §2 that empty relay array is expected after a
failure and is *not* evidence that signaling was fine; the `peer-connect-failed` code is the
evidence, because it can only be raised after SDP was exchanged. If you ever need the relay
post-mortem to be trustworthy, capture `getRelaySockets()` inside the `onError` handler and keep
it, rather than relying on the dump that `fail()` prints (the sockets may already be evicted).
That is a diagnostics improvement, not a fix for the disconnect.

**Verify a fix.** Reproduce on the bad network, join, and read
`copy(JSON.stringify(window.r6net(), null, 2))` (see `docs/MULTIPLAYER.md`). The failure is
fixed when `turn.configured` is `true`, at least one TURN URL is `turns:`/`transport=tcp`, and
`peers` show `state: "connected"`. Do not test TURN reachability on a home network — STUN will
succeed there and hide the bug.

---

## 4. `GL_INVALID_OPERATION: glDrawArrays: Mismatch between texture format and sampler type (signed/unsigned/float/shadow)`

Followed, after 256 repeats, by `WebGL: too many errors, no more errors will be reported for
this context.` This one **is** in our code, and it is not network-related.

**What the error means.** A shader sampler declared as one kind (`sampler2DShadow` for a shadow
map, `isampler2D`/`usampler2D` for integer textures, float otherwise) is bound to a texture of a
different internal format. In a three.js scene the overwhelmingly common instance is a material
compiled with `USE_SHADOWMAP` sampling a directional/spot light shadow *that is no longer a
depth texture*. The repeat count (256) and the "no more errors will be reported" line are the
same error re-fired every draw call until the driver throttles the log for that context — so the
on-screen result can look fine while the console is flooded, and later WebGL errors will be
**hidden**, which is why this matters beyond cosmetics.

**Where to look in this repo.** `src/game/Game.ts` `setQuality()` is the only place that mutates
shadow state at runtime:

```ts
this.renderer.shadowMap.enabled = q !== 'low';
this.lighting.key.shadow.mapSize.set(…);
this.lighting.key.shadow.map?.dispose();
(this.lighting.key.shadow as { map: THREE.WebGLRenderTarget | null }).map = null;
```

and it is reachable without the player touching a setting: `frame()` auto-downgrades quality
after ~4 s of slow frames when `autoQuality` is on (`Game.ts:944-948`), which is exactly what
happens on a weak GPU at the start of a match. So the sequence "matches start, frames are slow,
quality drops to low" is a credible trigger for this error appearing mid-game.

**Hypothesis, not yet proven.** Flipping `shadowMap.enabled` and nulling a light's `shadow.map`
while materials keep their compiled shadow chunk leaves the renderer binding a non-depth
texture to a `sampler2DShadow` for at least one frame. Confirm before "fixing": run the dev
build, toggle the quality select (or call `game.setQuality('low')` from the console) and watch
for the message; if it only appears on the downgrade, that is the path. Candidate fixes, smallest
first: drop the manual `map = null` (three recreates a disposed shadow map itself), or force
`needsUpdate` on shadow-receiving materials, or perform one render with shadows disabled before
enabling them again.

**Do not** treat this as the cause of the multiplayer disconnect. They are unrelated and both
appear in the same console because the deploy is a single bundle.

---

## 5. `Uncaught (in promise) Error: Could not establish connection. Receiving end does not exist.` and `Unchecked runtime.lastError: A listener indicated an asynchronous response by returning true, but the message channel closed…`

**What it is.** A browser extension talking to itself. Both strings are Chrome's
`chrome.runtime.sendMessage` / `runtime.lastError` messages, surfaced as page errors only because
an extension's content script runs in the page's context. The accompanying stack frames
(`document_start.js:16`, `filter.bundle.js:1`, `Hiding page and executing checks…`,
`Requesting verdict for this page`, `Verdict checks passed`) belong to the extension's filter,
not to `index-*.js`.

**Is it our bug?** No, and it cannot be fixed here. The practical consequence is that extension
noise inflates the error count and buries real failures — before diagnosing anything from a
screenshot, retry in a private window with extensions disabled, or in a clean profile, and see
which lines survive.

---

## Summary table

| Console text | Owner | Action |
|---|---|---|
| `WebSocket connection to 'wss://nostr…' failed` | public relay / local network | ignore unless every relay fails → then `no host answered yet` |
| `relay failure … blocked: … short-lived events` | that relay's policy | ignore; Trystero leases another on the next join |
| `[turn] room error … peer-connect-failed`, `[ice-failed (turn configured)]` | build config / network | TURN shipped but unusable: prefer `turns:`/TCP, check credential + quota |
| `… configure TURN via turnConfig or rtcConfig.iceServers` | build config | TURN was never compiled in: fix the deploy job's `VITE_TURN_*` |
| `GL_INVALID_OPERATION … Mismatch between texture format and sampler type` | this repo (`setQuality`) | runtime shadow toggle; investigate `Game.ts:225-234` |
| `Receiving end does not exist` / `lastError … message channel closed` | browser extension | ignore, retest in a clean profile |
