// Сцена docs/06: проектор (монетка), конус света, сообщение. Ничего не поворачивается к зрителю (решение 3).
import * as THREE from 'three'
import type { Manifest } from '../../shared/manifest'
import { TILE_HEIGHT, TILE_WIDTH } from '../../shared/manifest'
import { createHologramMaterial, setEffect, type SourceKind } from './hologram-material'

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
  projector: THREE.Group
  /** t — секунды. Микродрейф и вращение монетки зависят только от времени, не от камеры. */
  update(t: number): void
  dispose(): void
}

export function buildHologramScene(m: Pick<Manifest, 'mode' | 'geometry' | 'projector' | 'effect'>, texture: THREE.Texture, source: SourceKind = 'atlas'): HologramScene {
  const root = new THREE.Group()
  root.name = 'hologram'
  const projector = createProjector(m.projector.radius_m)
  root.add(projector)

  const h = m.geometry.world_height_m
  const w = h * (TILE_WIDTH / TILE_HEIGHT)
  const tint = new THREE.Color(m.effect.params.tint[0], m.effect.params.tint[1], m.effect.params.tint[2])
  const cone = createCone(m.projector.radius_m * 0.3, w * 0.55, h + GAP, m.projector.cone_opacity, tint)
  cone.position.y = COIN_HEIGHT
  root.add(cone)

  const segX = m.mode === 'volumetric' ? m.geometry.grid_w - 1 : 1
  const segY = m.mode === 'volumetric' ? m.geometry.grid_h - 1 : 1
  const material = createHologramMaterial(texture, source, m.mode, m.geometry.depth_scale)
  setEffect(material, m.effect)
  const message = new THREE.Mesh(new THREE.PlaneGeometry(w, h, segX, segY), material)
  message.name = 'message'
  const baseY = messageCenterY(h)
  message.position.y = baseY
  message.renderOrder = 2
  root.add(message)

  const spinRadPerS = (m.projector.spin_rpm * 2 * Math.PI) / 60
  return {
    root, message, material, projector,
    update(t) {
      // монетка симметрична по вращению, так что медленный поворот не читается как анимация
      projector.rotation.y = t * spinRadPerS
      // микродрейф — часть подачи: только сдвиг на миллиметры, никакого поворота
      message.position.set(0.0015 * Math.sin(t * 0.73), baseY + 0.0025 * Math.sin(t * 1.13 + 1.0), 0.001 * Math.sin(t * 0.41 + 2.0))
      material.uniforms.uTime.value = t
    },
    dispose() {
      root.traverse((o) => {
        const mesh = o as THREE.Mesh
        mesh.geometry?.dispose()
        const mat = mesh.material as THREE.Material | undefined
        mat?.dispose?.()
      })
    },
  }
}

export function addLights(scene: THREE.Scene) {
  scene.add(new THREE.HemisphereLight(0xdfefff, 0x202428, 1.4))
  const key = new THREE.DirectionalLight(0xffffff, 1.6)
  key.position.set(0.6, 1.2, 0.8)
  scene.add(key)
}
