import { chromium } from 'playwright';
// Look-pass screenshots + renderer stats: interior (Lobby), exterior (front), desaturated mesh check.
// Needs the QA preview on :4173. Usage: node tools/tests/shots-look.mjs <outdir>
const OUT = process.argv[2] ?? 'shots-look';
const URL = process.argv[3] ?? 'http://localhost:4173/';
const TOD = process.argv[4] ?? 'day';
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const p = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errs = [];
p.on('pageerror', (e) => errs.push(e.message));
p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
await p.goto(URL);
await p.waitForFunction(() => window.r6game?.ready, null, { timeout: 180000 });
await p.evaluate(() => { window.r6game.autoQuality = false; window.r6game.setQuality('high'); });
await p.evaluate((tod) => window.r6game.startTH({ ...window.r6game.defaultTH(), mission: 'elimination', operator: 'ash', tod }), TOD);
await p.waitForFunction(() => window.r6game.world.phase);
p.setDefaultTimeout(180000);
const frames = async (n = 25) => { for (let i = 0; i < n; i++) await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => r()))); };
await p.evaluate(() => {
  const g = window.r6game;
  const z = { moveF: 0, moveR: 0, sprint: false, fire: false, firePressed: false, ads: false, reload: false, melee: false, stance: null, lean: 0, interact: false, interactPressed: false, slot: null, alt: false, invert: false, jump: false, lookDYaw: 0, lookDPitch: 0, gadget: false, gadgetHeld: false, gadget2: false, gadget2Held: false, ping: false };
  window.__z = z;
  g.world.time = 0; g.phaseEnds = 9999; g.world.phase = 'action'; g.view = 'body';
  document.querySelectorAll('#hud, #overlay, #hint, #banner').forEach((e) => { e.style.display = 'none'; });
  g.player.damage = () => false;
  g.bots.forEach((b) => { b.update = () => z; b.s.damage = () => false; });
});
await frames(20);

const shot = async (name, place) => {
  await p.evaluate(([pos, yaw, pitch]) => {
    const g = window.r6game;
    g.player.teleport(new g.player.pos.constructor(...pos), yaw);
    g.player.pitch = pitch;
  }, place);
  await frames(30);
  await p.screenshot({ path: `${OUT}/${name}.png` });
};

// fixed spots from data/maps/house/rooms.json so before/after captures match exactly
await shot('lobby', [[-0.52, 0, -4.42], 0, -0.02]);
await shot('kitchen', [[0.78, 0, 4.81], 0, -0.1]);
await shot('hall_2f', [[-0.78, 3.5, -4.16], 0, -0.15]);
await shot('exterior', [[2.769, -2.3, -38.961], Math.PI, 0.02]);

const stats = await p.evaluate(() => {
  const g = window.r6game;
  const info = g.renderer.info;
  let meshes = 0, materials = 0, tex = 0, tris = 0;
  const mats = new Set();
  g.scene.traverse((o) => { if (o.isMesh) { meshes++; for (const m of [].concat(o.material)) mats.add(m.uuid); if (o.geometry?.index) tris += o.geometry.index.count / 3; else if (o.geometry?.attributes.position) tris += o.geometry.attributes.position.count / 3; } });
  materials = mats.size;
  for (const m of mats.values()) void m;
  return {
    drawCalls: info.render.calls, triangles: info.render.triangles, meshes, materials,
    programs: info.programs?.length ?? 0, textures: info.memory.textures, geometries: info.memory.geometries,
    env: !!g.scene.environment, envIntensity: g.scene.environmentIntensity,
    sceneTris: Math.round(tris),
  };
});
console.log(JSON.stringify(stats, null, 1));
console.log('errors:', errs.slice(0, 8));
await browser.close();
