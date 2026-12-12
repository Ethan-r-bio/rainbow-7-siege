// Paste this whole file into the DevTools console on https://ethan-r-bio.github.io/rainbow-7-siege/
// while on the network you want to test (school). It prints a table: OPEN = usable as a
// signalling relay there, BLOCKED = DNS/TCP/TLS refused, TIMEOUT = silently dropped.
//
// Then set the OPEN wss:// URLs as the VITE_RELAY_URLS repo variable (comma-separated,
// no spaces) and re-run the GitHub Pages workflow. See docs/MULTIPLAYER.md.
//
// "same-5" marks the five relays both players already use today: Trystero 0.27 seeds its
// relay shuffle with appId, so every tab in room r6s-temu-* picks these identical five.
(async () => {
  const targets = [
    // the five Trystero picks for appId 'r6s-temu' (why school<->school fails)
    'wss://nostr.overmind.lol',            // same-5 #1
    'wss://relay.angor.io',                // same-5 #2
    'wss://nostr.chaima.info',             // same-5 #3
    'wss://nostr-pub.wellorder.net',       // same-5 #4
    'wss://relay.wavlake.com',             // same-5 #5
    // the rest of the default pool, in case the five above are all refused
    'wss://bucket.coracle.social',
    'wss://fanfares.nostr1.com',
    'wss://no.str.cr',
    'wss://nostr-01.yakihonne.com',
    'wss://nostr.azzamo.net',
    'wss://nostr.data.haus',
    'wss://nostr.hifish.org',
    'wss://nostr.liberty.fans',
    'wss://nostr.sathoarder.com',
    'wss://nostrelay.circum.space',
    'wss://relay.ditto.pub',
    'wss://relay.dwadziesciajeden.pl',
    'wss://relay.fundstr.me',
    'wss://relay.guggero.org',
    'wss://relay.masize.com',
    'wss://relay.minibolt.info',
    'wss://relay.mostro.network',
    'wss://relay.nostr.com',
    'wss://relay.nostr.net',
    'wss://relay.nostrhub.fr',
    'wss://relay.notoshi.win',
    'wss://relay.primal.net',
    'wss://relay.snort.social',
    'wss://soloco.nl',
    'wss://yabu.me',
    // fallback strategy: if every nostr relay is BLOCKED, these tell you whether
    // @trystero-p2p/mqtt is worth switching to (different hosts, same probe).
    // Do NOT put these in VITE_RELAY_URLS — they speak MQTT, not nostr, so the
    // nostr strategy opens them and they close straight away.
    'mqtt:wss://broker.emqx.io:8084/mqtt',
    'mqtt:wss://broker.hivemq.com:8884/mqtt',
    'mqtt:wss://test.mosquitto.org:8081/mqtt',
  ];

  const probe = (entry) => new Promise((done) => {
    const isMqtt = entry.startsWith('mqtt:');
    const url = isMqtt ? entry.slice(5) : entry;
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      done({ url, protocol: isMqtt ? 'mqtt' : 'nostr', status, seed: entry.includes('same-5') ? 'same-5' : '' });
    };
    const timer = setTimeout(() => finish('TIMEOUT'), 6000);
    let socket;
    try {
      socket = isMqtt ? new WebSocket(url, 'mqtt') : new WebSocket(url);
    } catch (err) {
      clearTimeout(timer);
      return done({ url, protocol: isMqtt ? 'mqtt' : 'nostr', status: `ERROR ${err.name}`, seed: '' });
    }
    socket.onopen = () => finish('OPEN');
    socket.onerror = () => finish('BLOCKED');
  });

  const rows = await Promise.all(targets.map(probe));
  console.table(rows);
  // mqtt rows are not signalling relays for the nostr strategy — never pin them
  const open = rows.filter((r) => r.status === 'OPEN' && r.protocol === 'nostr').map((r) => r.url);
  console.log(
    open.length
      ? `OPEN relays (paste this as VITE_RELAY_URLS):\n${open.join(',')}`
      : 'No relay opened. Signalling must move host — try @trystero-p2p/mqtt on whichever mqtt row says OPEN.'
  );
})();
