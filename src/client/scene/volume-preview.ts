// The finished volume on the sender's side: the same bundle and scene the friend will see. Rotated with a finger,
// no auto-orbit (see below). Effect and height change on the fly: they are not baked into the bundle.
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { Manifest, Shape } from '../../shared/manifest'
import type { Effect } from '../../shared/effects'
import { addLights, buildHologramScene, messageCenterY, type HologramScene } from './hologram-scene'

export class VolumePreview {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly camera = new THREE.PerspectiveCamera(40, 512 / 910, 0.01, 20)
  readonly controls: OrbitControls
  manifest?: Manifest
  frames = 0
  private holo?: HologramScene
  private video?: HTMLVideoElement
  private texture?: THREE.VideoTexture
  private running = false

  constructor(private container: HTMLElement) {
    const canvas = document.createElement('canvas')
    container.append(canvas)
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
    this.renderer.setClearColor(0x000000, 1)
    addLights(this.scene)
    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.enablePan = false
    // no auto-rotation (request 2026-10-09): only the finger rotates it
    this.controls.minDistance = 0.3
    this.controls.maxDistance = 3
    new ResizeObserver(() => this.resize()).observe(container)
    this.resize()
    // off screen — do not render (like the studio preview)
    let onScreen = true
    new IntersectionObserver(([e]) => { onScreen = e.isIntersecting }).observe(container)
    this.renderer.setAnimationLoop(() => {
      if (!this.running || !this.holo || !onScreen) return
      this.controls.update()
      this.holo.update(performance.now() / 1000)
      this.renderer.render(this.scene, this.camera)
      this.frames++
    })
  }

  private resize() {
    const r = this.container.getBoundingClientRect()
    if (!r.width || !r.height) return
    this.renderer.setSize(r.width, r.height, false)
    this.camera.aspect = r.width / r.height
    this.camera.updateProjectionMatrix()
  }

  show(manifest: Manifest, atlasUrl: string) {
    this.dispose()
    this.manifest = manifest
    const v = document.createElement('video')
    v.src = atlasUrl
    v.muted = true
    v.loop = true
    v.playsInline = true
    this.video = v
    const tex = new THREE.VideoTexture(v)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.minFilter = THREE.LinearFilter
    tex.generateMipmaps = false
    this.texture = tex
    this.build()
    // start at an angle so the volume reads right away, not after the first turn
    this.camera.position.set(Math.sin(0.6), 0.12, Math.cos(0.6))
    this.reframe()
    this.controls.update()
    this.holo?.startIntro(performance.now() / 1000) // the sender sees the reveal just like the recipient
    this.running = true
    if (!this.paused) void v.play().catch(() => {})
  }

  private build() {
    if (!this.manifest || !this.texture) return
    if (this.holo) { this.scene.remove(this.holo.root); this.holo.dispose() }
    this.holo = buildHologramScene(this.manifest, this.texture)
    this.holo.setFit({ lift: this.manifest.geometry.lift_m ?? 0 })
    this.scene.add(this.holo.root)
  }

  setEffect(effect: Effect) {
    if (!this.manifest) return
    const before = this.holo?.state.stage
    this.manifest = { ...this.manifest, effect }
    this.holo?.setEffect(effect)
    // a different reveal stage — show it again
    if (this.holo && this.holo.state.stage !== before) this.holo.startIntro(performance.now() / 1000)
  }

  /** Size or "how 3D" changed: the scene is rebuilt with the new geometry, the video and the chosen view stay */
  setGeometry(patch: Partial<Manifest['geometry']>) {
    if (!this.manifest) return
    this.manifest = { ...this.manifest, geometry: { ...this.manifest.geometry, ...patch } }
    this.build()
    this.reframe()
  }
  /** for checks: the relief the preview draws now, m */
  get depthScale() { return this.manifest?.geometry.depth_scale }

  setHeight(h: number) {
    if (!this.manifest) return
    this.manifest = { ...this.manifest, geometry: { ...this.manifest.geometry, world_height_m: h } }
    this.build()
    this.reframe()
  }

  /**
   * The frame holds the whole composition from the coin to the top of the message: otherwise the lift above the projector is not visible.
   * The view direction chosen by the person is kept; only the center and distance change.
   */
  private reframe() {
    if (!this.manifest) return
    const g = this.manifest.geometry
    const top = messageCenterY(g.world_height_m) + g.world_height_m / 2 + (g.lift_m ?? 0)
    const dir = this.camera.position.clone().sub(this.controls.target)
    if (dir.lengthSq() < 1e-9) dir.set(0, 0, 1)
    dir.normalize()
    const fov = THREE.MathUtils.degToRad(this.camera.fov)
    const dist = Math.max(0.3, ((top * 1.25) / 2 / Math.tan(fov / 2)) * Math.max(1, 0.75 / this.camera.aspect) * 0.62)
    this.controls.target.set(0, top * 0.46, 0) // slightly below the middle: the coin needs room below
    this.camera.position.copy(this.controls.target).addScaledVector(dir, dist)
    this.controls.update()
  }

  /** Lift above the projector; the camera follows the message so it does not leave the frame */
  setLift(lift: number) {
    if (!this.manifest || !this.holo) return
    this.manifest = { ...this.manifest, geometry: { ...this.manifest.geometry, lift_m: lift } }
    this.holo.setFit({ lift })
    this.reframe()
  }

  fit() { return this.holo?.fit }

  setShape(shape: Shape) {
    if (!this.manifest) return
    this.manifest = { ...this.manifest, shape }
    this.holo?.setShape(shape)
  }

  effectIndex() { return this.holo?.material.uniforms.uEffect.value }

  pause() { this.running = false; this.video?.pause() }
  resume() { if (this.holo) { this.running = true; if (!this.paused) void this.video?.play().catch(() => {}) } }
  /** The studio pause button: the video stops, the scene (effects, finger rotation) stays alive */
  paused = false
  setPaused(p: boolean) {
    this.paused = p
    if (p) this.video?.pause()
    else if (this.running) void this.video?.play().catch(() => {})
  }

  dispose() {
    this.running = false
    if (this.holo) { this.scene.remove(this.holo.root); this.holo.dispose(); this.holo = undefined }
    this.texture?.dispose()
    if (this.video) { this.video.pause(); this.video.removeAttribute('src'); this.video.load() }
    this.video = undefined
    this.manifest = undefined
    this.frames = 0
  }
}
