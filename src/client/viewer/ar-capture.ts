// Запись в WebXR-AR. Изображение с камеры AR композитит система, холст страницы его не содержит.
// Получить его в запись можно только через функцию 'camera-access' (Raw Camera Access, Chrome на Android).
// three.js (r186) сам берёт кадр камеры через свой XRWebGLBinding и отдаёт его как текстуру —
// renderer.xr.getCameraTexture(). Каждый второй кадр: фон-камера + сцена → свой буфер → readPixels → 2D-холст,
// а 2D-холст уходит в MediaRecorder.
//
// Только средствами three.js. Первая версия рисовала камеру «сырым» GL: vertexAttribPointer писал в VAO,
// который three.js оставил привязанным (последний нарисованный объект — голограмма), и на экране она пропадала,
// а в записи была (tests/e2e/ar-capture.e2e.ts).
import * as THREE from 'three'

function cameraBackground(): THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
  // изображение камеры выровнено по виду: на весь кадр, без кадрирования
  const mat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: { uCam: { value: null } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy * 2.0, 0.0, 1.0); }',
    fragmentShader: `uniform sampler2D uCam; varying vec2 vUv;
      void main(){ gl_FragColor = texture2D(uCam, vUv);
      #include <colorspace_fragment>
      }`,
  })
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat)
  m.frustumCulled = false
  return m
}

export class ArCapture {
  readonly canvas = document.createElement('canvas')
  private ctx2d = this.canvas.getContext('2d')!
  private rt?: THREE.WebGLRenderTarget
  private pixels?: Uint8Array
  private image?: ImageData
  private bgScene = new THREE.Scene()
  private bg = cameraBackground()
  private bgCamera = new THREE.Camera()
  private tick = 0
  active = false

  static supported(session: XRSession): boolean {
    return !!(session as any).enabledFeatures?.includes?.('camera-access') && typeof (window as any).XRWebGLBinding !== 'undefined'
  }

  constructor(private renderer: THREE.WebGLRenderer, _session: XRSession) {
    this.bgScene.add(this.bg)
  }

  private ensure(w: number, h: number) {
    if (this.rt && this.rt.width === w && this.rt.height === h) return
    this.rt?.dispose()
    this.rt = new THREE.WebGLRenderTarget(w, h, { colorSpace: THREE.SRGBColorSpace })
    this.pixels = new Uint8Array(w * h * 4)
    this.image = new ImageData(w, h)
    this.canvas.width = w
    this.canvas.height = h
  }

  /** Вызывать в XR-кадре после основной отрисовки. */
  frame(frame: XRFrame, refSpace: XRReferenceSpace, scene: THREE.Scene) {
    if (!this.active || this.tick++ % 2) return
    const view = frame.getViewerPose(refSpace)?.views[0]
    const cam = (view as any)?.camera as { width: number; height: number } | undefined
    if (!view || !cam) return
    const camTex = (this.renderer.xr as any).getCameraTexture?.(cam) as THREE.Texture | undefined
    if (!camTex) return
    const scale = Math.min(1, 1280 / Math.max(cam.width, cam.height))
    const w = Math.round(cam.width * scale), h = Math.round(cam.height * scale)
    this.ensure(w, h)
    this.bg.material.uniforms.uCam.value = camTex

    const xrCam = (this.renderer.xr.getCamera() as THREE.ArrayCamera).cameras?.[0] ?? this.renderer.xr.getCamera()
    const prevTarget = this.renderer.getRenderTarget()
    const prevAutoClear = this.renderer.autoClear
    const prevXr = this.renderer.xr.enabled
    this.renderer.xr.enabled = false
    try {
      this.renderer.setRenderTarget(this.rt!)
      this.renderer.autoClear = false
      this.renderer.clear()
      this.renderer.render(this.bgScene, this.bgCamera) // фон — изображение камеры
      this.renderer.render(scene, xrCam) // поверх — сцена с той же камерой, что у вида
      this.renderer.readRenderTargetPixels(this.rt!, 0, 0, w, h, this.pixels!)
    } finally {
      this.renderer.autoClear = prevAutoClear
      this.renderer.setRenderTarget(prevTarget)
      this.renderer.xr.enabled = prevXr
    }
    // readPixels — снизу вверх; переворачиваем построчно
    const src = this.pixels!, dst = this.image!.data, row = w * 4
    for (let y = 0; y < h; y++) dst.set(src.subarray((h - 1 - y) * row, (h - y) * row), y * row)
    this.ctx2d.putImageData(this.image!, 0, 0)
  }

  dispose() {
    this.rt?.dispose()
    this.bg.geometry.dispose()
    this.bg.material.dispose()
    this.active = false
  }
}
