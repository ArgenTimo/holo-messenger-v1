// AR (docs/06): сессия immersive-ar, хит-тест, указатель на поверхности, касание → проектор, якорь, DOM-оверлей.
// Любой отказ на пути (нет сессии, нет хит-теста) → null, и вызывающий показывает 3D-просмотрщик (A5).
import * as THREE from 'three'
import { frameDone } from './frame-hook'
import type { Player } from './player'
import { addLights } from '../scene/hologram-scene'
import { placeAt, placeInFront } from './placement'
import { ArCapture } from './ar-capture'
import { XrDepthFeed, XR_DEPTH_INIT } from '../scene/contact'

export interface ArHandle {
  end(): void
  replace(): void
  /** Холст для записи демо (камера + голограмма) или null, если телефон не даёт камеру в AR */
  capture: ArCapture | null
}

export interface ArEvents {
  /** ?debug=1 — состояние AR поверх экрана, чтобы видеть причину на телефоне */
  onDebug?(info: Record<string, unknown>): void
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
      // depth-sensing — для глитча касания (рука входит в голограмму); нет — просто без него
      optionalFeatures: ['dom-overlay', 'anchors', 'light-estimation', 'camera-access', 'depth-sensing'],
      domOverlay: { root: overlay },
      depthSensing: XR_DEPTH_INIT,
    })
  } catch (e) {
    console.info(`[ar] сессия не открылась: ${(e as Error).message}`)
    return null
  }

  let hitSource: XRHitTestSource
  try {
    const viewerSpace = await session.requestReferenceSpace('viewer')
    // Только плоскости (по умолчанию): пол, стол, подоконник — это плоскости. entityTypes ['plane','point']
    // на Android маркер больше не показывал (2026-10-09) — вернули как было. «Где угодно» — касанием без поверхности.
    if (!session.requestHitTestSource) throw new Error('requestHitTestSource недоступен')
    const src = await session.requestHitTestSource({ space: viewerSpace })
    if (!src) throw new Error('requestHitTestSource недоступен')
    hitSource = src
  } catch (e) {
    console.info(`[ar] хит-тест недоступен: ${(e as Error).message}`)
    ev.onDebug?.({ ошибка_хит_теста: (e as Error).message })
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

  const capture = ArCapture.supported(session) ? new ArCapture(renderer, session) : null
  const depth = new XrDepthFeed(session)
  let placed = false
  let frames = 0
  let hitFrames = 0
  let anchor: XRAnchor | undefined
  let lastHit: XRHitTestResult | undefined
  let firstFrame = false
  const refSpace = () => renderer.xr.getReferenceSpace()!

  // Касания по кнопкам оверлея не должны ставить проектор
  const swallow = (e: Event) => e.preventDefault()
  overlay.addEventListener('beforexrselect', swallow)

  const onSelect = () => {
    if (placed) return
    const xrCam = renderer.xr.getCamera()
    if (reticle.visible) {
      // на найденную поверхность, лицом к телефону
      placeAt(root, { position: reticle.position }, new THREE.Vector3().setFromMatrixPosition(xrCam.matrixWorld))
      lastHit?.createAnchor?.()?.then((a) => { anchor = a }).catch(() => {})
    } else {
      // поверхности нет — прямо перед телефоном, в воздухе
      placeInFront(root, xrCam)
    }
    root.visible = true
    placed = true
    reticle.visible = false
    ev.onPlaced()
  }
  session.addEventListener('select', onSelect)

  const cleanup = () => {
    renderer.setAnimationLoop(null)
    overlay.removeEventListener('beforexrselect', swallow)
    session.removeEventListener('select', onSelect)
    hitSource.cancel()
    anchor?.delete()
    capture?.dispose()
    depth.dispose()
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
      if (hits.length) hitFrames++
      // указатель лежит на поверхности: берём только точку, кольцо и так горизонтально
      if (pose) reticle.position.set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z)
    } else if (anchor) {
      // якорь уточняет точку по мере того, как система лучше понимает стол; поворот по-прежнему не берём
      const pose = frame.getPose(anchor.anchorSpace, refSpace())
      // якорь уточняет только точку; разворот, заданный при постановке, не трогаем
      if (pose) root.position.set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z)
    }
    const xrCam = renderer.xr.getCamera()
    player.frame(performance.now() / 1000, xrCam)
    if (placed) depth.update(frame, refSpace())
    renderer.render(scene, camera)
    capture?.frame(frame, refSpace(), scene)
    frameDone() // запись демо копирует кадр (с подписью) сразу после отрисовки
    const hooks = (window as any).__holo
    if (hooks) hooks.frames = (hooks.frames ?? 0) + 1
    if (!firstFrame) { firstFrame = true; ev.onFirstFrame() }
    if (ev.onDebug && ++frames % 15 === 0) {
      ev.onDebug({
        функции: (session as any).enabledFeatures?.join(', ') ?? '?',
        кадров: frames,
        кадров_с_попаданием: hitFrames,
        маркер: reticle.visible,
        маркер_где: reticle.visible ? reticle.position.toArray().map((v) => v.toFixed(2)).join(' ') : '—',
        поставлено: placed,
        запись: capture ? (capture.active ? 'идёт' : 'готова') : 'нет camera-access',
        касание: depth.available ? `карта глубины, кадров ${depth.frames}` : 'нет depth-sensing',
      })
    }
  })
  ev.onSearching()

  return {
    capture,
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
