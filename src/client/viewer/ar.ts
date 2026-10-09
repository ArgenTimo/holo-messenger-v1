// AR (docs/06): сессия immersive-ar, хит-тест, указатель на поверхности, касание → проектор, якорь, DOM-оверлей.
// Любой отказ на пути (нет сессии, нет хит-теста) → null, и вызывающий показывает 3D-просмотрщик (A5).
import * as THREE from 'three'
import type { Player } from './player'
import { addLights } from '../scene/hologram-scene'
import { placeAt } from './placement'

export interface ArHandle { end(): void; replace(): void }

export interface ArEvents {
  onEnd(): void
  onPlaced(): void
  onSearching(): void
  onFirstFrame(): void
}

export async function arSupported(): Promise<boolean> {
  try {
    return !!navigator.xr && (await navigator.xr.isSessionSupported('immersive-ar'))
  } catch {
    return false
  }
}

function createReticle(): THREE.Mesh {
  // кольцо-указатель: симметричное, лежит в плоскости XZ — ориентация не нужна
  const g = new THREE.RingGeometry(0.045, 0.055, 48)
  g.rotateX(-Math.PI / 2)
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x7fd8ff, transparent: true, opacity: 0.85, depthTest: false }))
  m.visible = false
  m.renderOrder = 10
  return m
}

export async function startAr(renderer: THREE.WebGLRenderer, player: Player, overlay: HTMLElement, ev: ArEvents): Promise<ArHandle | null> {
  const xr = navigator.xr
  if (!xr) return null
  let session: XRSession
  try {
    session = await xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test', 'local'],
      optionalFeatures: ['dom-overlay', 'anchors', 'light-estimation'],
      domOverlay: { root: overlay },
    })
  } catch (e) {
    console.info(`[ar] сессия не открылась: ${(e as Error).message}`)
    return null
  }

  let hitSource: XRHitTestSource
  try {
    const viewerSpace = await session.requestReferenceSpace('viewer')
    const src = await session.requestHitTestSource?.({ space: viewerSpace })
    if (!src) throw new Error('requestHitTestSource недоступен')
    hitSource = src
  } catch (e) {
    console.info(`[ar] хит-тест недоступен: ${(e as Error).message}`)
    await session.end().catch(() => {})
    return null
  }

  renderer.xr.enabled = true
  renderer.xr.setReferenceSpaceType('local')
  try {
    await renderer.xr.setSession(session)
  } catch (e) {
    console.info(`[ar] не удалось подключить рендерер: ${(e as Error).message}`)
    renderer.xr.enabled = false
    hitSource.cancel()
    await session.end().catch(() => {})
    return null
  }

  const scene = new THREE.Scene()
  addLights(scene)
  const reticle = createReticle()
  scene.add(reticle)
  const root = player.holo.root
  root.visible = false
  scene.add(root)
  const camera = new THREE.PerspectiveCamera()

  let placed = false
  let anchor: XRAnchor | undefined
  let lastHit: XRHitTestResult | undefined
  let firstFrame = false
  const refSpace = () => renderer.xr.getReferenceSpace()!

  // Касания по кнопкам оверлея не должны ставить проектор
  const swallow = (e: Event) => e.preventDefault()
  overlay.addEventListener('beforexrselect', swallow)

  const onSelect = () => {
    if (placed || !reticle.visible) return
    placeAt(root, { position: reticle.position })
    root.visible = true
    placed = true
    reticle.visible = false
    lastHit?.createAnchor?.()?.then((a) => { anchor = a }).catch(() => {})
    ev.onPlaced()
  }
  session.addEventListener('select', onSelect)

  const cleanup = () => {
    renderer.setAnimationLoop(null)
    overlay.removeEventListener('beforexrselect', swallow)
    session.removeEventListener('select', onSelect)
    hitSource.cancel()
    anchor?.delete()
    renderer.xr.enabled = false
    player.pause()
    scene.remove(root)
    root.visible = true
  }
  session.addEventListener('end', () => { cleanup(); ev.onEnd() }, { once: true })

  renderer.setAnimationLoop((_t, frame?: XRFrame) => {
    if (!frame) return
    if (!placed) {
      const hits = frame.getHitTestResults(hitSource)
      lastHit = hits[0]
      const pose = lastHit?.getPose(refSpace())
      reticle.visible = !!pose
      // указатель лежит на поверхности: берём только точку, кольцо и так горизонтально
      if (pose) reticle.position.set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z)
    } else if (anchor) {
      // якорь уточняет точку по мере того, как система лучше понимает стол; поворот по-прежнему не берём
      const pose = frame.getPose(anchor.anchorSpace, refSpace())
      if (pose) placeAt(root, { position: pose.transform.position })
    }
    const xrCam = renderer.xr.getCamera()
    player.frame(performance.now() / 1000, xrCam)
    renderer.render(scene, camera)
    const hooks = (window as any).__holo
    if (hooks) hooks.frames = (hooks.frames ?? 0) + 1
    if (!firstFrame) { firstFrame = true; ev.onFirstFrame() }
  })
  ev.onSearching()

  return {
    end: () => void session.end().catch(() => {}),
    replace: () => {
      // «Переставить» просто возвращает в режим поиска (docs/06)
      placed = false
      root.visible = false
      anchor?.delete()
      anchor = undefined
      player.pause()
      ev.onSearching()
    },
  }
}
