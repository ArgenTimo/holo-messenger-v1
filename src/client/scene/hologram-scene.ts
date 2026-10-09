// Сцена docs/06: проектор (монетка), конус света, сообщение. Ничего не поворачивается к зрителю (решение 3).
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
const GAP = 0.012 // зазор между монеткой и низом сообщения

/** Высота центра сообщения над поверхностью. Полосы развёртки зависят от мировой y — превью ставит плоскость туда же. */
export const messageCenterY = (heightM: number) => COIN_HEIGHT + GAP + heightM / 2

/** Выпуклая монетка: тело вращения, без лицевой стороны и надписей — ориентация при постановке не важна. */
export function createProjector(radius: number): THREE.Group {
  const g = new THREE.Group()
  g.name = 'projector'
  const h = COIN_HEIGHT
  // профиль: дно → бок → скруглённый выпуклый верх → центр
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
  // светящееся кольцо по краю верха — тоже тело вращения
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(radius * 0.82, 0.0016, 8, 96),
    new THREE.MeshBasicMaterial({ color: 0x7fd8ff, transparent: true, opacity: 0.9 }),
  )
  ring.rotation.x = Math.PI / 2
  ring.position.y = h * 0.82
  g.add(ring)
  // эмиттер в центре
  const lens = new THREE.Mesh(new THREE.CircleGeometry(radius * 0.32, 48), new THREE.MeshBasicMaterial({ color: 0xbfeeff }))
  lens.rotation.x = -Math.PI / 2
  lens.position.y = h + 0.0004
  g.add(lens)
  return g
}

/** Конус света от верхней грани монетки вверх, аддитивно, гаснет к верху. */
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
  /** Все материалы сообщения (лицевая поверхность и задняя оболочка) */
  materials: THREE.ShaderMaterial[]
  /** Эффект на лету; если у него другая сцена или частицы — обстановка пересобирается */
  setEffect(effect: Manifest['effect']): void
  /** Масштаб сообщения (проектор своего размера не меняет) и подъём над проектором, м. Конус дотягивается сам */
  setFit(fit: Partial<Fit>): void
  /** Форма плоского сообщения — на лету, видео не меняется */
  setShape(shape: Shape | undefined): void
  /** Сдвиг и увеличение видео внутри формы */
  setShapeView(view: ShapeView | undefined): void
  /** Вступление: сначала прорисовывается сцена эффекта, затем появляется фигура. Без вызова — всё видно сразу */
  startIntro(t: number): void
  /** Текущее состояние вступления и сцены — для проверок */
  readonly state: { stage: Stage; draw: number; reveal: number; particles: string[] }
  readonly fit: Fit
  /** Точка проектора / сцены — источник звука */
  projector: THREE.Group
  /** t — секунды. Микродрейф и вращение монетки зависят только от времени, не от камеры. */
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
  // шаг сетки для оценки растяжения в шейдере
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
    // задняя оболочка: тонкий слой за фигурой, едет вместе с сообщением (дочерний объект)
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

  // ---- обстановка: сцена эффекта, конус, лучи, частицы — пересобирается при смене эффекта ----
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
    // лучи — у голограммы; молнии — у электричества; нужна маска атласа или форма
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
    // частицы эффекта: от фигуры (маска атласа) или от формы
    if (source === 'atlas' || shapeIndex > 0) {
      for (const [look, rate] of [[p.p1_look, p.p1_rate], [p.p2_look, p.p2_rate]] as const) {
        const pts = createParticles(texture, look ?? 0, rate ?? 0, [w, h])
        if (pts) { (pts.material as THREE.ShaderMaterial).uniforms.uShape.value = shapeIndex; root.add(pts); next.particles.push(pts) }
      }
    }
    d = next
  }
  dress(m.effect)

  // ---- вступление ----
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
      message.position.y = baseY // сразу, а не со следующим кадром дрейфа
      if (d?.cone) {
        // конус — от линзы до верха сообщения при любых масштабе и подъёме
        const coneH = coneHeight()
        d.cone.geometry.dispose()
        d.cone.geometry = new THREE.CylinderGeometry(w * 0.55 * fit.scale, coneBottom, coneH, 64, 1, true).translate(0, coneH / 2, 0)
        ;(d.cone.material as THREE.ShaderMaterial).uniforms.uHeight.value = coneH
      }
    },
    setShape(shape) {
      const sh = m.mode === 'flat' ? shape : 'silhouette' // у объёмного форма — сам человек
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
      // вступление: сцена прорисовывается, потом фигура появляется; без вступления — всё сразу
      const e = introStart === undefined ? Infinity : t - introStart
      const draw = ease(e / INTRO.stage)
      const reveal = Math.min(1, Math.max(0, (e - INTRO.stage * 0.85) / INTRO.reveal))
      state.draw = draw
      state.reveal = reveal
      state.particles = (d?.particles ?? []).map((p) => p.name)
      if (d?.coin) {
        // монетка симметрична по вращению, так что медленный поворот не читается как анимация
        d.coin.rotation.y = t * spinRadPerS
        d.coin.scale.setScalar(Math.max(0.001, draw))
      }
      d?.stageObj?.update(t, draw)
      if (d?.cone) (d.cone.material as THREE.ShaderMaterial).uniforms.uOpacity.value = m.projector.cone_opacity * reveal
      // микродрейф — часть подачи: только сдвиг на миллиметры, никакого поворота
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
