// One head-on frame of the message, without the surrounding scene: for the studio preview and the preview ↔ view check (S4).
import * as THREE from 'three'
import { TILE_HEIGHT, TILE_WIDTH } from '../../shared/manifest'
import { messageCenterY } from './hologram-scene'

export const STILL_W = 256
export const STILL_H = Math.round((STILL_W * TILE_HEIGHT) / TILE_WIDTH)

/** Orthographic camera framing the message plane of height heightM exactly at its edges. */
export function frameCamera(heightM: number): THREE.OrthographicCamera {
  const w = (heightM * TILE_WIDTH) / TILE_HEIGHT
  const cy = messageCenterY(heightM)
  const cam = new THREE.OrthographicCamera(-w / 2, w / 2, cy + heightM / 2, cy - heightM / 2, 0.01, 10)
  cam.position.set(0, 0, 1)
  cam.updateMatrixWorld()
  return cam
}

export function messagePlane(material: THREE.Material, heightM: number): THREE.Mesh {
  const w = (heightM * TILE_WIDTH) / TILE_HEIGHT
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, heightM), material)
  mesh.position.y = messageCenterY(heightM)
  return mesh
}

/** RGBA frame of STILL_W × STILL_H. offsetY — plane offset in the world (for check C2). */
export function renderStill(renderer: THREE.WebGLRenderer, material: THREE.ShaderMaterial, heightM: number, time: number, offsetY = 0): Uint8Array {
  const scene = new THREE.Scene()
  const mesh = messagePlane(material, heightM)
  mesh.position.y += offsetY
  scene.add(mesh)
  const rt = new THREE.WebGLRenderTarget(STILL_W, STILL_H, { colorSpace: THREE.SRGBColorSpace })
  const prevTarget = renderer.getRenderTarget()
  const prevXr = renderer.xr.enabled
  const prevTime = material.uniforms.uTime.value
  const prevReveal = material.uniforms.uReveal?.value
  if (material.uniforms.uReveal) material.uniforms.uReveal.value = 1 // the snapshot shows the fully revealed figure
  renderer.xr.enabled = false
  material.uniforms.uTime.value = time
  // the frame after seeking: do not wait for the browser's new-frame notification (with Web Audio it does not always come) — upload the current one
  const tex = material.uniforms.uAtlas?.value as THREE.Texture | undefined
  if (tex && (tex as THREE.VideoTexture).isVideoTexture) tex.needsUpdate = true
  renderer.setRenderTarget(rt)
  renderer.setClearColor(0x000000, 0)
  renderer.clear()
  renderer.render(scene, frameCamera(heightM))
  const px = new Uint8Array(STILL_W * STILL_H * 4)
  renderer.readRenderTargetPixels(rt, 0, 0, STILL_W, STILL_H, px)
  renderer.setRenderTarget(prevTarget)
  renderer.xr.enabled = prevXr
  material.uniforms.uTime.value = prevTime
  if (material.uniforms.uReveal) material.uniforms.uReveal.value = prevReveal
  rt.dispose()
  mesh.geometry.dispose()
  return px
}

/** Wait until the video shows the frame at time t (pause + seek + rVFC). */
export async function videoAt(video: HTMLVideoElement, t: number): Promise<void> {
  video.pause()
  if (Math.abs(video.currentTime - t) > 0.001) {
    await new Promise<void>((r) => { video.addEventListener('seeked', () => r(), { once: true }); video.currentTime = t })
  }
  await new Promise<void>((r) => {
    const done = setTimeout(r, 400)
    video.requestVideoFrameCallback?.(() => { clearTimeout(done); r() })
  })
}

export function toBase64(px: Uint8Array): string {
  let s = ''
  for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000))
  return btoa(s)
}
