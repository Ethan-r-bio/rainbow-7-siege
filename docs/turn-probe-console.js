// Does the TURN server actually work from HERE? Paste into the DevTools console on the
// game page while on the network you want to test (school). Fill in the credentials from
// Settings > Secrets and variables > Actions > VITE_TURN_USERNAME / VITE_TURN_PASSWORD.
//
// `iceTransportPolicy: 'relay'` means the only way to get a candidate is to be granted a
// TURN allocation — so `typ relay` = the port is reachable AND the credentials are valid.
// No candidate = one of those two is false, whichever the game's log says.
(async () => {
  const iceServers = [{
    urls: [
      'turn:global.relay.metered.ca:80?transport=tcp',
      'turns:global.relay.metered.ca:443?transport=tcp',
      'turn:global.relay.metered.ca:443',
    ],
    username: '<VITE_TURN_USERNAME>',
    credential: '<VITE_TURN_PASSWORD>',
  }];

  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
  const found = [];
  const done = new Promise((resolve) => {
    pc.onicecandidate = (e) => {
      if (!e.candidate) return resolve();
      found.push(e.candidate.candidate);
      console.log(e.candidate.candidate);
    };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') resolve();
    };
    setTimeout(resolve, 15000);
  });

  pc.createDataChannel('probe');
  await pc.setLocalDescription(await pc.createOffer());
  await done;
  pc.close();

  const relay = found.filter((c) => /typ relay/.test(c));
  console.log(relay.length
    ? `PASS — ${relay.length} relay candidate(s): TURN allocation granted.\n${relay.join('\n')}`
    : 'FAIL — no relay candidate. The port is blocked or the credentials are dead.');
})();
