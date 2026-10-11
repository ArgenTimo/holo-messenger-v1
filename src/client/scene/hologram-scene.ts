// Scene per docs/06: projector (coin), light cone, message. Nothing turns toward the viewer (decision 3).
import * as THREE from 'three'
import type { Manifest } from '../../shared/manifest'
import { TILE_HEIGHT, TILE_WIDTH } from '../../shared/manifest'
import { createHologramMaterial, setEffect, setShape, setShapeView, type SourceKind } from './hologram-material'
import { SHAPE_INDEX, type Shape, type ShapeView } from '../../shared/manifest'
import { createRays } from './rays'
import { createParticles } from './particles'
import { createStage, INTRO, type StageObject } from './stages'
import { EFFECT_STAGE, effectParam, type Stage } from '../../shared/effects'

export const COIN_HEIGHT = 0.014
const GAP = 0.012 // gap between the coin and the bottom of the message

/** Height of the message center above the surface. Scanlines depend on world y — the preview puts the plane in the same place. */
export const messageCenterY = (heightM: number) => COIN_HEIGHT + GAP + heightM / 2

/** Convex coin: a solid of revolution with no face or lettering — orientation at placement does not matter. */
export function createProjector(radius: number): THREE.Group {
  const g = new THREE.Group()
  g.name = 'projector'
  const h = COIN_HEIGHT
  // profile: bottom → side → rounded convex top → center
  const pts: THREE.Vector2[] = [new THREE.Vector2(0, 0), new THREE.Vector2(radius * 0.96, 0), new THREE.Vector2(radius, h * 0.15), new THREE.Vector2(radius, h * 0.55)]
  for (let i = 0; i <= 12; i++) {
    const t = i / 12
    const x = radius * (1 - t)
    pts.push(new THREE.Vector2(x, h * 0.55 + h * 0.45 * Math.sin((t * Math.PI) / 2) ** 0.8))
  }
  const body = new THREE.Mesh(
    new THREE.LatheGeometry(pts, 64),
    new THREE.MeshStandardMaterial({ color: 0x2a3038, metalness: 0.85, roughness: 0.32 }),
  )
  body.name = 'coin'
  g.add(body)
  // glowing ring along the top edge — also a solid of revolution
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(radius * 0.82, 0.0016, 8, 96),
    new THREE.MeshBasicMaterial({ color: 0x7fd8ff, transparent: true, opacity: 0.9 }),
  )
  ring.rotation.x = Math.PI / 2
  ring.position.y = h * 0.82
  g.add(ring)
  // emitter in the center
  const lens = new THREE.Mesh(new THREE.CircleGeometry(radius * 0.32, 48), new THREE.MeshBasicMaterial({ color: 0xbfeeff }))
  lens.rotation.x = -Math.PI / 2
  lens.position.y = h + 0.0004
  g.add(lens)
  return g
}

/** Light cone from the coin's top face upward, additive, fading toward the top. */
export function createCone(bottomRadius: number, topRadius: number, height: number, opacity: number, tint: THREE.Color): THREE.Mesh {
  const geo = new THREE.CylinderGeometry(topRadius, bottomRadius, height, 64, 1, true)
  geo.translate(0, height / 2, 0)
  const mat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    uniforms: { uOpacity: { value: opacity }, uHeight: { value: height }, uTint: { value: tint } },
    vertexShader: `varying float vY; varying vec3 vN; varying vec3 vView;
      void main(){ vY = position.y; vec4 mv = modelViewMatrix * vec4(position,1.0); vView = normalize(-mv.xyz); vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform float uOpacity; uniform float uHeight; uniform vec3 uTint; varying float vY; varying vec3 vN; varying vec3 vView;
      void main(){ float fade = pow(1.0 - clamp(vY / uHeight, 0.0, 1.0), 1.6);
        float edge = pow(1.0 - abs(dot(normalize(vN), normalize(vView))), 1.5);
        gl_FragColor = vec4(uTint * (0.35 + edge), 1.0) * uOpacity * fade; }`,
  })
  const cone = new THREE.Mesh(geo, mat)
  cone.name = 'cone'
  return cone
}

export interface HologramScene {
  root: THREE.Group
  message: THREE.Mesh
  material: THREE.ShaderMaterial
  /** All message materials (front surface and back shell) */
  materials: THREE.ShaderMaterial[]
  /** Effect on the fly; if it has a different stage or particles, the surroundings are rebuilt */
  setEffect(effect: Manifest['effect']): void
  /** Message scale (the projector keeps its size) and lift above the projector, m. The cone stretches by itself */
  setFit(fit: Partial<Fit>): void
  /** Flat message shape — on the fly, the video does not change */
  setShape(shape: Shape | undefined): void
  /** Video offset and zoom inside the shape */
  setShapeView(view: ShapeView | undefined): void
  /** Intro: first the effect's stage is drawn, then the figure appears. Without the call everything is visible at once */
  startIntro(t: number): void
  /** Current intro and stage state — for checks */
  readonly state: { stage: Stage; draw: number; reveal: number; particles: string[] }
  readonly fit: Fit
  /** Projector / stage point — the sound source */
  projector: THREE.Group
  /** t — seconds. Micro-drift and the coin's rotation depend only on time, not on the camera. */
  update(t: number): void
  dispose(): void
}

export interface Fit { scale: number; lift: number }
export const FIT_LIMITS = { scale: [0.4, 2.5] as const, lift: [0, 0.5] as const }

const ease = (x: number) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3

export function buildHologramScene(m: Pick<Manifest, 'mode' | 'geometry' | 'projector' | 'effect' | 'shape' | 'shape_view'>, texture: THREE.Texture, source: SourceKind = 'atlas'): HologramScene {
  const root = new THREE.Group()
  root.name = 'hologram'
  const projector = new THREE.Group()
  projector.name = 'projector'
  root.add(projector)

  const h = m.geometry.world_height_m
  const w = h * (TILE_WIDTH / TILE_HEIGHT)
  const fit: Fit = { scale: 1, lift: 0 }
  let baseY = messageCenterY(h)
  let shapeIndex = SHAPE_INDEX[(m.mode === 'flat' ? m.shape : undefined) ?? 'silhouette']

  const segX = m.mode === 'volumetric' ? m.geometry.grid_w - 1 : 1
  const segY = m.mode === 'volumetric' ? m.geometry.grid_h - 1 : 1
  const material = createHologramMaterial(texture, source, m.mode, m.geometry.depth_scale)
  // grid step for estimating stretch in the shader
  const gridUniforms = (mat: THREE.ShaderMaterial) => {
    mat.uniforms.uGridStep.value.set(1 / Math.max(1, segX), 1 / Math.max(1, segY))
    mat.uniforms.uCellM.value = h / Math.max(1, segY)
  }
  gridUniforms(material)
  setEffect(material, m.effect)
  const geometry = new THREE.PlaneGeometry(w, h, segX, segY)
  const message = new THREE.Mesh(geometry, material)
  message.name = 'message'
  const materials = [material]
  if (m.mode === 'volumetric') {
    // back shell: a thin layer behind the figure, moves with the message (child object)
    const shellMat = createHologramMaterial(texture, source, m.mode, m.geometry.depth_scale, true)
    gridUniforms(shellMat)
    setEffect(shellMat, m.effect)
    const shell = new THREE.Mesh(geometry, shellMat)
    shell.name = 'shell'
    shell.renderOrder = 1
    message.add(shell)
    materials.push(shellMat)
  }
  message.position.y = baseY
  message.renderOrder = 2
  root.add(message)
  for (const mat of materials) { setShape(mat, m.mode === 'flat' ? m.shape : 'silhouette'); setShapeView(mat, m.shape_view) }

  // ---- surroundings: effect stage, cone, rays, particles — rebuilt when the effect changes ----
  type Dressing = { stage: Stage; key: string; coin?: THREE.Group; stageObj?: StageObject | null; cone?: THREE.Mesh; rays?: THREE.Mesh; particles: THREE.Points[] }
  let d: Dressing | undefined
  const disposeObj = (o: THREE.Object3D) => o.traverse((x) => {
    const mesh = x as THREE.Mesh
    mesh.geometry?.dispose()
    ;(mesh.material as THREE.Material | undefined)?.dispose?.()
  })
  const coneHeight = () => GAP + fit.lift + h * fit.scale
  const coneBottom = m.projector.radius_m * 0.3

  function dress(effect: Manifest['effect']) {
    const stage = EFFECT_STAGE[effect.id]
    const p = effect.params
    const key = `${stage}|${p.p1_look ?? 0}|${p.p2_look ?? 0}|${(p.p1_rate ?? 0) > 0}|${(p.p2_rate ?? 0) > 0}`
    if (d?.key === key) return
    if (d) {
      for (const o of [d.coin, d.stageObj?.group, d.cone, d.rays, ...d.particles]) if (o) { o.parent?.remove(o); disposeObj(o) }
    }
    const tint = new THREE.Color(...p.tint)
    const tint2 = new THREE.Color(...(p.tint2 ?? p.tint))
    const next: Dressing = { stage, key, particles: [] }
    if (stage === 'coin') {
      next.coin = createProjector(m.projector.radius_m)
      projector.add(next.coin)
      next.cone = createCone(coneBottom, w * 0.55 * fit.scale, coneHeight(), m.projector.cone_opacity, tint)
      next.cone.position.y = COIN_HEIGHT
      root.add(next.cone)
    } else {
      next.stageObj = createStage(stage, m.projector.radius_m, tint, tint2)
      if (next.stageObj) projector.add(next.stageObj.group)
    }
    // rays for the hologram; lightning for electric; needs the atlas mask or a shape
    if ((stage === 'coin' || stage === 'tesla') && (source === 'atlas' || shapeIndex > 0)) {
      next.rays = createRays(texture, {
        mode: m.mode, depthScale: m.geometry.depth_scale, size: [w, h],
        start: new THREE.Vector3(0, stage === 'tesla' ? 0.022 : COIN_HEIGHT + 0.0005, 0),
        tint: stage === 'tesla' ? new THREE.Color(0.85, 0.92, 1.0) : tint.clone(),
        opacity: stage === 'tesla' ? 0.9 : Math.min(0.55, Math.max(0.2, m.projector.cone_opacity * 2.2)),
      })
      const ru = (next.rays.material as THREE.ShaderMaterial).uniforms
      ru.uArc.value = stage === 'tesla' ? effectParam(p, 'arcs') : 0
      ru.uShape.value = shapeIndex
      root.add(next.rays)
    }
    // effect particles: from the figure (atlas mask) or from the shape
    if (source === 'atlas' || shapeIndex > 0) {
      for (const [look, rate] of [[p.p1_look, p.p1_rate], [p.p2_look, p.p2_rate]] as const) {
        const pts = createParticles(texture, look ?? 0, rate ?? 0, [w, h])
        if (pts) { (pts.material as THREE.ShaderMaterial).uniforms.uShape.value = shapeIndex; root.add(pts); next.particles.push(pts) }
      }
    }
    d = next
  }
  dress(m.effect)

  // ---- intro ----
  let introStart: number | undefined
  const state = { stage: EFFECT_STAGE[m.effect.id], draw: 1, reveal: 1, particles: [] as string[] }

  const spinRadPerS = (m.projector.spin_rpm * 2 * Math.PI) / 60
  return {
    root, message, material, materials, projector, fit, state,
    startIntro(t) { introStart = t },
    setFit(next) {
      const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v))
      if (next.scale !== undefined) fit.scale = clamp(next.scale, FIT_LIMITS.scale)
      if (next.lift !== undefined) fit.lift = clamp(next.lift, FIT_LIMITS.lift)
      message.scale.setScalar(fit.scale)
      baseY = COIN_HEIGHT + GAP + fit.lift + (h * fit.scale) / 2
      message.position.y = baseY // right away, not on the next drift frame
      if (d?.cone) {
        // the cone goes from the lens to the top of the message at any scale and lift
        const coneH = coneHeight()
        d.cone.geometry.dispose()
        d.cone.geometry = new THREE.CylinderGeometry(w * 0.55 * fit.scale, coneBottom, coneH, 64, 1, true).translate(0, coneH / 2, 0)
        ;(d.cone.material as THREE.ShaderMaterial).uniforms.uHeight.value = coneH
      }
    },
    setShape(shape) {
      const sh = m.mode === 'flat' ? shape : 'silhouette' // for volumetric the shape is the person
      shapeIndex = SHAPE_INDEX[sh ?? 'silhouette']
      for (const mat of materials) setShape(mat, sh)
      if (d?.rays) (d.rays.material as THREE.ShaderMaterial).uniforms.uShape.value = shapeIndex
      for (const pts of d?.particles ?? []) (pts.material as THREE.ShaderMaterial).uniforms.uShape.value = shapeIndex
    },
    setShapeView(view) {
      for (const mat of materials) setShapeView(mat, view)
    },
    setEffect(effect) {
      for (const mat of materials) setEffect(mat, effect)
      dress(effect)
      state.stage = EFFECT_STAGE[effect.id]
      ;(d?.cone?.material as THREE.ShaderMaterial | undefined)?.uniforms.uTint.value.setRGB(...effect.params.tint)
      if (d?.rays && d.stage === 'coin') (d.rays.material as THREE.ShaderMaterial).uniforms.uTint.value.setRGB(...effect.params.tint)
    },
    update(t) {
      // intro: the stage is drawn, then the figure appears; without the intro — everything at once
      const e = introStart === undefined ? Infinity : t - introStart
      const draw = ease(e / INTRO.stage)
      const reveal = Math.min(1, Math.max(0, (e - INTRO.stage * 0.85) / INTRO.reveal))
      state.draw = draw
      state.reveal = reveal
      state.particles = (d?.particles ?? []).map((p) => p.name)
      if (d?.coin) {
        // the coin is rotationally symmetric, so a slow spin does not read as animation
        d.coin.rotation.y = t * spinRadPerS
        d.coin.scale.setScalar(Math.max(0.001, draw))
      }
      d?.stageObj?.update(t, draw)
      if (d?.cone) (d.cone.material as THREE.ShaderMaterial).uniforms.uOpacity.value = m.projector.cone_opacity * reveal
      // micro-drift is part of the presentation: only a millimeter shift, no rotation
      message.position.set(0.0015 * Math.sin(t * 0.73), baseY + 0.0025 * Math.sin(t * 1.13 + 1.0), 0.001 * Math.sin(t * 0.41 + 2.0))
      message.visible = reveal > 0
      for (const mat of materials) { mat.uniforms.uTime.value = t; mat.uniforms.uReveal.value = reveal }
      for (const o of [d?.rays, ...(d?.particles ?? [])]) {
        if (!o) continue
        const u = (o.material as THREE.ShaderMaterial).uniforms
        u.uTime.value = t
        u.uMsgCenter.value.copy(message.position)
        u.uMsgScale.value = fit.scale
        if (u.uReveal) u.uReveal.value = reveal
        o.visible = reveal > 0
      }
    },
    dispose() {
      disposeObj(root)
    },
  }
}

export function addLights(scene: THREE.Scene) {
  scene.add(new THREE.HemisphereLight(0xdfefff, 0x202428, 1.4))
  const key = new THREE.DirectionalLight(0xffffff, 1.6)
  key.position.set(0.6, 1.2, 0.8)
  scene.add(key)
}
