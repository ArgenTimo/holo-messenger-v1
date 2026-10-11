// Reveal stages: what the message stands on and how it appears — each effect has its own (EFFECT_STAGE).
//   coin      — projector coin, cone, rays (hologram)
//   pentagram — a fiery pentagram is drawn on the floor, the figure rises out of it (fire)
//   mist      — swirling mist at the floor (ghost, ash)
//   frost     — a snowflake in an ice circle (ice)
//   tesla     — a metal ring with a coil, lightning strikes the figure (electric)
//   pedestal  — a golden disc (gold)
//   grid      — a glowing pixel platform (digital, VHS)
// Everything is drawn by shaders, no textures. Nothing turns toward the viewer (decision 3).
import * as THREE from 'three'
import type { Stage } from '../../shared/effects'

/**
 * Intro, s: the stage is drawn, and the figure starts to appear while it is still being drawn (figureAt).
 * The voice starts at once: a second of an empty platform under a talking voice read as "is it loading?" (audit 2026-10-11).
 */
export const INTRO = { stage: 1.0, figureAt: 0.4, reveal: 1.4 }

export interface StageObject {
  group: THREE.Group
  /** draw — how much of the stage is drawn, 0..1 */
  update(t: number, draw: number): void
}

const GLOW_VS = /* glsl */ `
  attribute float aS;
  varying float vS;
  varying vec2 vUv;
  void main() { vS = aS; vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`

/** Glowing lines along a path, drawn as draw grows (aS — fraction of the path length) */
function sigil(paths: THREE.Vector2[][], width: number, color: THREE.Color, y: number): THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> {
  const pos: number[] = [], s: number[] = [], idx: number[] = []
  let total = 0
  for (const path of paths) for (let i = 1; i < path.length; i++) total += path[i].distanceTo(path[i - 1])
  let acc = 0
  for (const path of paths) {
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i]
      const d = b.clone().sub(a).normalize()
      const n = new THREE.Vector2(-d.y, d.x).multiplyScalar(width / 2)
      const base = pos.length / 3
      const s0 = acc / total
      acc += b.distanceTo(a)
      const s1 = acc / total
      for (const [p, sv] of [[a.clone().add(n), s0], [a.clone().sub(n), s0], [b.clone().add(n), s1], [b.clone().sub(n), s1]] as const) {
        pos.push(p.x, y, p.y); s.push(sv)
      }
      idx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3)
    }
  }
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
  g.setAttribute('aS', new THREE.Float32BufferAttribute(s, 1))
  g.setIndex(idx)
  const m = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    uniforms: { uDraw: { value: 0 }, uColor: { value: color }, uTime: { value: 0 } },
    vertexShader: GLOW_VS,
    fragmentShader: /* glsl */ `
      uniform float uDraw; uniform vec3 uColor; uniform float uTime; varying float vS;
      void main() {
        if (vS > uDraw) discard;
        float head = smoothstep(0.04, 0.0, uDraw - vS) * step(uDraw, 0.999); // bright "head" of the drawing line
        float flick = 0.8 + 0.2 * sin(uTime * 11.0 + vS * 40.0);
        gl_FragColor = vec4(uColor * (1.2 * flick + 2.5 * head), 1.0);
      }`,
  })
  const mesh = new THREE.Mesh(g, m)
  mesh.renderOrder = 1
  return mesh
}

/** A floor disc with a procedural shader (mist, ice, grid, glow) */
function disc(radius: number, fragment: string, uniforms: Record<string, THREE.IUniform>, blending: THREE.Blending = THREE.AdditiveBlending) {
  const g = new THREE.CircleGeometry(radius, 64)
  g.rotateX(-Math.PI / 2)
  const m = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending, side: THREE.DoubleSide,
    uniforms: { uTime: { value: 0 }, uDraw: { value: 0 }, ...uniforms },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: /* glsl */ `
      uniform float uTime; uniform float uDraw; varying vec2 vUv;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise2(vec2 p) { vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y); }
      float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { v += a * noise2(p); p *= 2.03; a *= 0.5; } return v; }
      ${fragment}`,
  })
  // a couple of millimeters above the floor with a depth offset: otherwise the disc z-fights with the 3D view floor — a star of streaks
  m.polygonOffset = true
  m.polygonOffsetFactor = -2
  m.polygonOffsetUnits = -2
  const mesh = new THREE.Mesh(g, m)
  mesh.position.y = 0.002
  mesh.renderOrder = 0
  return mesh
}

const circlePath = (r: number, n = 96, start = Math.PI / 2) =>
  Array.from({ length: n + 1 }, (_, i) => new THREE.Vector2(Math.cos(start + (i / n) * Math.PI * 2) * r, Math.sin(start + (i / n) * Math.PI * 2) * r))

function pentagramPaths(r: number) {
  // the star in one stroke: every other vertex
  const star = [0, 2, 4, 1, 3, 0].map((k) => { const a = Math.PI / 2 + (k * 2 * Math.PI) / 5; return new THREE.Vector2(Math.cos(a) * r * 0.92, Math.sin(a) * r * 0.92) })
  return [circlePath(r), star, circlePath(r * 0.82)]
}

function snowflakePaths(r: number) {
  const paths: THREE.Vector2[][] = [circlePath(r)]
  for (let k = 0; k < 6; k++) {
    const a = (k * Math.PI) / 3
    const dir = new THREE.Vector2(Math.cos(a), Math.sin(a))
    paths.push([new THREE.Vector2(0, 0), dir.clone().multiplyScalar(r * 0.9)])
    for (const f of [0.45, 0.68]) { // branches
      const p = dir.clone().multiplyScalar(r * f)
      for (const side of [-1, 1]) {
        const b = new THREE.Vector2(Math.cos(a + side * 0.6), Math.sin(a + side * 0.6)).multiplyScalar(r * 0.2)
        paths.push([p, p.clone().add(b)])
      }
    }
  }
  return paths
}

/** Effect stage. radius — projector radius from the manifest; tint/tint2 — effect colors */
export function createStage(stage: Stage, radius: number, tint: THREE.Color, tint2: THREE.Color): StageObject | null {
  const group = new THREE.Group()
  group.name = `stage-${stage}`
  const R = radius * 2.2 // floor signs are wider than the coin
  const updates: ((t: number, draw: number) => void)[] = []
  const add = (o: THREE.Mesh, u = true) => {
    group.add(o)
    const mat = o.material as THREE.ShaderMaterial
    if (u) updates.push((t, draw) => { mat.uniforms.uTime.value = t; if (mat.uniforms.uDraw) mat.uniforms.uDraw.value = draw })
  }

  if (stage === 'pentagram') {
    add(sigil(pentagramPaths(R), 0.0035, tint2.clone().multiplyScalar(1.1), 0.003))
    // heat inside the circle
    add(disc(R, `uniform vec3 uColor; void main(){ vec2 p = vUv - 0.5; float r = length(p) * 2.0;
      float n = fbm(p * 6.0 + vec2(0.0, -uTime * 0.6));
      gl_FragColor = vec4(uColor * (1.0 - r) * (0.25 + 0.5 * n) * uDraw, 1.0); }`, { uColor: { value: tint2.clone() } }))
  } else if (stage === 'mist') {
    add(disc(R * 1.3, `uniform vec3 uColor; void main(){ vec2 p = vUv - 0.5; float r = length(p) * 2.0;
      float a = atan(p.y, p.x);
      float n = fbm(vec2(a * 1.5 + uTime * 0.15, r * 3.0 - uTime * 0.2));
      float alpha = smoothstep(1.0, 0.2, r) * (0.25 + 0.6 * n) * uDraw;
      gl_FragColor = vec4(uColor, alpha * 0.55); }`, { uColor: { value: tint.clone().lerp(new THREE.Color(1, 1, 1), 0.5) } }, THREE.NormalBlending))
  } else if (stage === 'frost') {
    add(disc(R, `uniform vec3 uColor; void main(){ vec2 p = vUv - 0.5; float r = length(p) * 2.0;
      float n = fbm(p * 18.0);
      gl_FragColor = vec4(uColor * (0.15 + 0.35 * n) * smoothstep(1.0, 0.6, r) * uDraw, 1.0); }`, { uColor: { value: tint2.clone() } }))
    add(sigil(snowflakePaths(R * 0.95), 0.0025, new THREE.Color(0.85, 0.95, 1.0), 0.003))
  } else if (stage === 'tesla') {
    const ring = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.3, 0.005, 12, 96), new THREE.MeshStandardMaterial({ color: 0x9aa4ae, metalness: 0.9, roughness: 0.25 }))
    ring.rotation.x = Math.PI / 2
    ring.position.y = 0.005
    group.add(ring)
    const coil = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.35, radius * 0.45, 0.02, 32), new THREE.MeshStandardMaterial({ color: 0xb87333, metalness: 0.8, roughness: 0.35 }))
    coil.position.y = 0.01
    group.add(coil)
    add(disc(radius * 1.6, `uniform vec3 uColor; void main(){ float r = length(vUv - 0.5) * 2.0;
      float flash = step(0.7, fract(sin(floor(uTime * 15.0) * 12.9898) * 43758.5453));
      gl_FragColor = vec4(uColor * smoothstep(1.0, 0.0, r) * (0.15 + 0.6 * flash) * uDraw, 1.0); }`, { uColor: { value: tint.clone() } }))
    updates.push((_t, draw) => { const k = Math.max(0.001, Math.min(1, draw * 1.5)); ring.scale.setScalar(k); coil.scale.setScalar(k) })
  } else if (stage === 'pedestal') {
    const ped = new THREE.Mesh(new THREE.CylinderGeometry(radius * 1.25, radius * 1.4, 0.018, 64), new THREE.MeshStandardMaterial({ color: 0xf2c14e, metalness: 0.85, roughness: 0.25, emissive: 0x8a5a10, emissiveIntensity: 0.6 }))
    ped.position.y = 0.009
    ped.name = 'pedestal'
    group.add(ped)
    add(disc(radius * 1.6, `uniform vec3 uColor; void main(){ float r = length(vUv - 0.5) * 2.0;
      gl_FragColor = vec4(uColor * smoothstep(1.0, 0.7, r) * smoothstep(0.6, 0.95, r) * (0.6 + 0.4 * sin(uTime * 2.0)) * uDraw, 1.0); }`, { uColor: { value: tint2.clone() } }))
    updates.push((_t, draw) => { ped.scale.set(1, Math.max(0.001, draw), 1) })
  } else if (stage === 'grid') {
    add(disc(R, `uniform vec3 uColor; void main(){ vec2 p = vUv - 0.5; float r = length(p) * 2.0;
      vec2 g = abs(fract(p * 28.0) - 0.5);
      float line = smoothstep(0.46, 0.5, max(g.x, g.y));
      float cell = step(0.8, fract(sin(dot(floor(p * 28.0) + floor(uTime * 6.0), vec2(12.9898, 78.233))) * 43758.5453));
      float reveal = step(r, uDraw * 1.05);
      gl_FragColor = vec4(uColor * (line * 0.9 + cell * 0.35) * smoothstep(1.0, 0.7, r) * reveal, 1.0); }`, { uColor: { value: tint.clone() } }))
  } else {
    return null // coin — hologram-scene builds the coin, cone and rays
  }
  return { group, update: (t, draw) => { for (const u of updates) u(t, draw) } }
}
