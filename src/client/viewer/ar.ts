// AR (docs/06): immersive-ar session, hit test, surface reticle, tap → projector, anchor, DOM overlay.
// Any failure along the way (no session, no hit test) → null, and the caller shows the 3D viewer (A5).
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
  /** Canvas for demo recording (camera + hologram), or null if the phone does not expose the camera in AR */
  capture: ArCapture | null
}

export interface ArEvents {
  /** ?debug=1 — AR state over the screen, to see the cause on the phone */
  onDebug?(info: Record<string, unknown>): void
  onEnd(): void
  onPlaced(): void
  onSearching(): void
  onFirstFrame(): void
  /** the reticle found a surface (true) or lost it (false): the hint changes from "move the phone" to "tap here" */
  onSurface?(found: boolean): void
  /** the session did not open: 'denied' — the person refused the camera, 'failed' — anything else */
  onFail?(reason: 'denied' | 'failed'): void
}

export async function arSupported(): Promise<boolean> {
  try {
    return !!navigator.xr && (await navigator.xr.isSessionSupported('immersive-ar'))
  } catch {
    return false
  }
}

function createReticle(): THREE.Mesh {
  // reticle: a ring with a dot in the middle, symmetric, lies in the XZ plane — no orientation needed.
  // 15 cm across and pulsing: on a patterned floor a thin small ring is easy to miss
  const g = new THREE.RingGeometry(0.065, 0.078, 64)
  g.rotateX(-Math.PI / 2)
  const mat = new THREE.MeshBasicMaterial({ color: 0x7fd8ff, transparent: true, opacity: 0.9, depthTest: false })
  const m = new THREE.Mesh(g, mat)
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.012, 24).rotateX(-Math.PI / 2), mat)
  m.add(dot)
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
      // depth-sensing — for the contact glitch (a hand entering the hologram); without it we simply go without
      optionalFeatures: ['dom-overlay', 'anchors', 'light-estimation', 'camera-access', 'depth-sensing'],
      domOverlay: { root: overlay },
      depthSensing: XR_DEPTH_INIT,
    })
  } catch (e) {
    console.info(`[ar] session did not open: ${(e as Error).message}`)
    const name = (e as Error).name
    ev.onFail?.(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'failed')
    return null
  }

  let hitSource: XRHitTestSource
  try {
    const viewerSpace = await session.requestReferenceSpace('viewer')
    // Planes only (the default): floor, table, windowsill are planes. With entityTypes ['plane','point']
    // Android stopped showing the reticle (2026-10-09) — reverted. "Anywhere" is a tap without a surface.
    if (!session.requestHitTestSource) throw new Error('requestHitTestSource is unavailable')
    const src = await session.requestHitTestSource({ space: viewerSpace })
    if (!src) throw new Error('requestHitTestSource is unavailable')
    hitSource = src
  } catch (e) {
    console.info(`[ar] hit test unavailable: ${(e as Error).message}`)
    ev.onDebug?.({ hit_test_error: (e as Error).message })
    await session.end().catch(() => {})
    return null
  }

  renderer.xr.enabled = true
  renderer.xr.setReferenceSpaceType('local')
  try {
    await renderer.xr.setSession(session)
  } catch (e) {
    console.info(`[ar] could not attach the renderer: ${(e as Error).message}`)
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

  // Taps on overlay buttons must not place the projector
  const swallow = (e: Event) => e.preventDefault()
  overlay.addEventListener('beforexrselect', swallow)

  const onSelect = () => {
    if (placed) return
    const xrCam = renderer.xr.getCamera()
    if (reticle.visible) {
      // on the found surface, facing the phone
      placeAt(root, { position: reticle.position }, new THREE.Vector3().setFromMatrixPosition(xrCam.matrixWorld))
      lastHit?.createAnchor?.()?.then((a) => { anchor = a }).catch(() => {})
    } else {
      // no surface — right in front of the phone, in the air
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
      if (reticle.visible !== !!pose) ev.onSurface?.(!!pose)
      reticle.visible = !!pose
      if (pose) {
        // pulse: "here" — the eye catches movement
        const s = performance.now() / 1000
        reticle.scale.setScalar(1 + 0.12 * Math.sin(s * 5))
        ;(reticle.material as THREE.MeshBasicMaterial).opacity = 0.7 + 0.25 * Math.sin(s * 5)
      }
      if (hits.length) hitFrames++
      // the reticle lies on the surface: take only the point, the ring is horizontal anyway
      if (pose) reticle.position.set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z)
    } else if (anchor) {
      // the anchor refines the point as the system understands the table better; still ignore rotation
      const pose = frame.getPose(anchor.anchorSpace, refSpace())
      // the anchor refines only the point; keep the orientation set at placement
      if (pose) root.position.set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z)
    }
    const xrCam = renderer.xr.getCamera()
    player.frame(performance.now() / 1000, xrCam)
    if (placed) depth.update(frame, refSpace())
    renderer.render(scene, camera)
    capture?.frame(frame, refSpace(), scene)
    frameDone() // demo recording copies the frame (with the caption) right after rendering
    const hooks = (window as any).__holo
    if (hooks) hooks.frames = (hooks.frames ?? 0) + 1
    if (!firstFrame) { firstFrame = true; ev.onFirstFrame() }
    if (ev.onDebug && ++frames % 15 === 0) {
      ev.onDebug({
        features: (session as any).enabledFeatures?.join(', ') ?? '?',
        frames: frames,
        frames_with_hit: hitFrames,
        reticle: reticle.visible,
        reticle_at: reticle.visible ? reticle.position.toArray().map((v) => v.toFixed(2)).join(' ') : '—',
        placed: placed,
        recording: capture ? (capture.active ? 'running' : 'ready') : 'no camera-access',
        contact: depth.available ? `depth map, frames ${depth.frames}` : 'no depth-sensing',
      })
    }
  })
  ev.onSearching()

  return {
    capture,
    end: () => void session.end().catch(() => {}),
    replace: () => {
      // "Move" just returns to search mode (docs/06)
      placed = false
      root.visible = false
      anchor?.delete()
      anchor = undefined
      player.pause()
      ev.onSearching()
    },
  }
}
