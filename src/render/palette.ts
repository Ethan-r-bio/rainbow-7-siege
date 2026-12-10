import * as THREE from 'three';

/**
 * Tactical low-poly palette. Destruction tiers are colour-coded the way the
 * brief asks (soft = red family, semi = yellow family, solid = white family)
 * but kept muted so the E3-2014 chiaroscuro lighting carries the mood.
 * Press [T] in-game for the saturated "tier X-ray" overlay.
 */
export const PAL = {
  /** soft walls: wallpaper tone — reads differently from bare plaster hard walls */
  softWall: new THREE.Color('#a7766a'),
  softCore: new THREE.Color('#e6dccb'),
  semiWall: new THREE.Color('#bb9b60'),
  semiCore: new THREE.Color('#8a6a3c'),
  stud: new THREE.Color('#6d5232'),
  studDark: new THREE.Color('#4c3922'),
  baseboard: new THREE.Color('#5a3f27'),
  solidWall: new THREE.Color('#e4e0d6'),
  solidExt: new THREE.Color('#d7d2c6'),
  concrete: new THREE.Color('#8f8c86'),
  concreteDark: new THREE.Color('#5d5b57'),
  woodFloor: new THREE.Color('#a77d4c'),
  woodDark: new THREE.Color('#5e4128'),
  roof: new THREE.Color('#4a4a4f'),
  hatch: new THREE.Color('#9a6b3d'),
  reinforced: new THREE.Color('#6f747a'),
  barricade: new THREE.Color('#b08a55'),
  castle: new THREE.Color('#3d4a3c'),
  shutter: new THREE.Color('#8c9196'),
  grass: new THREE.Color('#5d6b3e'),
  dirt: new THREE.Color('#7b6a52'),
  asphalt: new THREE.Color('#3a3b3e'),
  sidewalk: new THREE.Color('#9a978f'),
  water: new THREE.Color('#2f4a55'),
  metal: new THREE.Color('#5b6067'),
  darkMetal: new THREE.Color('#2b2e33'),
  glass: new THREE.Color('#9fc3d0'),
  attackerCloth: new THREE.Color('#6b6a4b'),
  defenderCloth: new THREE.Color('#2f3742'),
  terroristCloth: new THREE.Color('#7a6650'),
};

export const TIER_XRAY = {
  soft: new THREE.Color('#ff3b2f'),
  semi: new THREE.Color('#ffd23a'),
  solid: new THREE.Color('#ffffff'),
};

const matCache = new Map<string, THREE.Material>();

/**
 * Surface detail: a CC0 albedo/normal pair sampled triplanar in world space,
 * because the batched world geometry carries no UVs. Only the albedo's
 * luminance is used, so the destruction-tier colour coding (soft/semi/solid)
 * stays exactly as it is and gains grime and a normal-lit surface on top.
 */
export type DetailKind = 'plaster' | 'wood' | 'concrete' | 'asphalt' | 'fabric';

interface DetailUniforms {
  uDetailColor: { value: THREE.Texture | null };
  uDetailNormal: { value: THREE.Texture | null };
  uDetailScale: { value: number };
  uDetailAmount: { value: number };
  uDetailBump: { value: number };
}

/** tiles per metre, strength, normal relief */
const DETAILS: Record<DetailKind, { scale: number; amount: number; bump: number }> = {
  plaster: { scale: 0.55, amount: 1, bump: 0.8 },
  wood: { scale: 0.9, amount: 1, bump: 0.6 },
  concrete: { scale: 0.35, amount: 1, bump: 0.9 },
  asphalt: { scale: 0.22, amount: 1, bump: 0.8 },
  fabric: { scale: 2.4, amount: 0.85, bump: 0.5 },
};

/** 0 disables every detail sample (low quality / headless tests) */
export const DETAIL_LEVEL = { value: 1 };

/** Vite inlines BASE_URL; Node (tests) has no import.meta.env */
const TEX_BASE = (import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';

const detailCache = new Map<DetailKind, DetailUniforms>();
function detailUniforms(kind: DetailKind): DetailUniforms {
  let u = detailCache.get(kind);
  if (!u) {
    const cfg = DETAILS[kind];
    const base = `${TEX_BASE}assets/tex/${kind}_`;
    const set: DetailUniforms = { uDetailColor: { value: null }, uDetailNormal: { value: null }, uDetailScale: { value: cfg.scale }, uDetailAmount: { value: 0 }, uDetailBump: { value: cfg.bump } };
    // headless (node tests): no canvas and no image loader — the uniforms stay empty and the amount stays 0
    if (typeof document !== 'undefined') {
      const loader = new THREE.TextureLoader();
      const color = loader.load(`${base}color.jpg`, () => { set.uDetailAmount.value = cfg.amount; });
      color.colorSpace = THREE.SRGBColorSpace;
      const normal = loader.load(`${base}normal.jpg`);
      for (const t of [color, normal]) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 4; }
      set.uDetailColor.value = color;
      set.uDetailNormal.value = normal;
    }
    u = set;
    detailCache.set(kind, u);
  }
  return u;
}

/** 1×1 white sampler so a material without a detail kind still binds a valid texture (an unbound sampler2D aliases the shadow map and the draw fails) */
const NO_DETAIL_TEX = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
NO_DETAIL_TEX.needsUpdate = true;
const NO_DETAIL: DetailUniforms = {
  uDetailColor: { value: NO_DETAIL_TEX },
  uDetailNormal: { value: NO_DETAIL_TEX },
  uDetailScale: { value: 1 },
  uDetailAmount: { value: 0 },
  uDetailBump: { value: 0 },
};

const DETAIL_GLSL = `
varying vec3 vWNrm;
uniform sampler2D uDetailColor;
uniform sampler2D uDetailNormal;
uniform float uDetailScale;
uniform float uDetailAmount;
uniform float uDetailBump;
uniform float uDetailLevel;
vec3 detailWeights() {
  vec3 w = abs(vWNrm); w *= w; w *= w;
  return w / max(w.x + w.y + w.z, 1e-4);
}
vec3 detailAlbedo(vec3 p) {
  vec3 w = detailWeights();
  return texture2D(uDetailColor, p.zy).rgb * w.x + texture2D(uDetailColor, p.xz).rgb * w.y + texture2D(uDetailColor, p.xy).rgb * w.z;
}
vec3 detailNormalWorld(vec3 p) {
  vec3 w = detailWeights();
  vec3 nx = texture2D(uDetailNormal, p.zy).xyz * 2.0 - 1.0;
  vec3 ny = texture2D(uDetailNormal, p.xz).xyz * 2.0 - 1.0;
  vec3 nz = texture2D(uDetailNormal, p.xy).xyz * 2.0 - 1.0;
  return vec3(nx.z * w.x + ny.x * w.y + nz.x * w.z,
              nx.y * w.x + ny.z * w.y + nz.y * w.z,
              nx.x * w.x + ny.y * w.y + nz.z * w.z);
}`;

/**
 * Interior exposure: indirect (ambient/hemisphere) light is attenuated inside
 * the House volume so rooms read dark against the bright exterior — the
 * E3 2014 "dark interior, hard sun shafts through windows" look. Direct
 * sun/moon light still enters through windows and breach holes via the
 * shadow map, so a fresh hole literally lets light in.
 */
export const INTERIOR = { uInteriorAmb: { value: 0.32 } };
export function patchInterior<T extends THREE.Material>(m: T, kind?: DetailKind): T {
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uInteriorAmb = INTERIOR.uInteriorAmb;
    shader.uniforms.uDetailLevel = DETAIL_LEVEL;
    for (const [k, v] of Object.entries(kind ? detailUniforms(kind) : NO_DETAIL)) shader.uniforms[k] = v;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWPos;\nvarying vec3 vWNrm;')
      .replace('#include <project_vertex>', `#include <project_vertex>
#ifdef USE_INSTANCING
vWPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
vWNrm = normalize(mat3(modelMatrix * instanceMatrix) * objectNormal);
#else
vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
vWNrm = normalize(mat3(modelMatrix) * objectNormal);
#endif`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vWPos;\nuniform float uInteriorAmb;\n${DETAIL_GLSL}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
        vec3 dP = vWPos * uDetailScale;
        float dAmt = uDetailAmount * uDetailLevel;
        vec3 dAlb = dAmt > 0.0 ? detailAlbedo(dP) : vec3(1.0);
        float dLum = dot(dAlb, vec3(0.299, 0.587, 0.114));
        diffuseColor.rgb *= mix(1.0, clamp(dLum * 2.3, 0.62, 1.3), dAmt);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor *= mix(1.0, 0.72 + 0.6 * dLum, dAmt);`)
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>
        if (dAmt > 0.001) {
          vec3 dN = normalize(vWNrm + detailNormalWorld(dP) * uDetailBump * dAmt);
          normal = normalize((viewMatrix * vec4(dN, 0.0)).xyz);
        }`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        {
          vec3 dIn = min(vWPos - vec3(-9.5, -3.6, -7.45), vec3(9.75, 6.75, 6.65) - vWPos);
          float inside = smoothstep(0.0, 0.3, min(min(dIn.x, dIn.y), dIn.z));
          reflectedLight.indirectDiffuse *= mix(1.0, uInteriorAmb, inside);
          reflectedLight.indirectSpecular *= mix(1.0, uInteriorAmb, inside);
        }`);
  };
  m.customProgramCacheKey = () => `interior-v3:${kind ?? ''}`;
  return m;
}

/** Shared flat-shaded vertex-colour material (one per flag set) — keeps draw state tiny. */
export function vcMaterial(opts: { emissive?: boolean; transparent?: boolean; side?: THREE.Side; metal?: number; rough?: number; detail?: DetailKind } = {}): THREE.MeshStandardMaterial {
  const key = JSON.stringify(opts);
  let m = matCache.get(key) as THREE.MeshStandardMaterial | undefined;
  if (!m) {
    m = new THREE.MeshStandardMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: opts.rough ?? 0.86,
      metalness: opts.metal ?? 0.02,
      transparent: !!opts.transparent,
      opacity: opts.transparent ? 0.45 : 1,
      side: opts.side ?? THREE.FrontSide,
    });
    if (opts.emissive) {
      m.emissive = new THREE.Color('#ffffff');
      m.emissiveIntensity = 0;
    }
    patchInterior(m, opts.detail);
    matCache.set(key, m);
  }
  return m;
}

export function colorMat(color: THREE.ColorRepresentation, opts: { rough?: number; metal?: number; emissive?: THREE.ColorRepresentation; emissiveIntensity?: number; transparent?: number } = {}) {
  const key = `c:${new THREE.Color(color).getHexString()}:${JSON.stringify(opts)}`;
  let m = matCache.get(key) as THREE.MeshStandardMaterial | undefined;
  if (!m) {
    m = new THREE.MeshStandardMaterial({
      color,
      flatShading: true,
      roughness: opts.rough ?? 0.8,
      metalness: opts.metal ?? 0.05,
      emissive: opts.emissive ? new THREE.Color(opts.emissive) : undefined,
      emissiveIntensity: opts.emissiveIntensity ?? (opts.emissive ? 1 : 0),
      transparent: opts.transparent !== undefined,
      opacity: opts.transparent ?? 1,
      depthWrite: opts.transparent === undefined,
    });
    patchInterior(m);
    matCache.set(key, m);
  }
  return m;
}
