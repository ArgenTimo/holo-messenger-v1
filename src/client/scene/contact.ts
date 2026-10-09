// Глитч касания: рука или предмет входит в голограмму — вокруг него ~1 см чистого пространства, дальше 1–2 см глитча.
// Идея — из holo-web (решение 0028, shared/src/contact.ts): касание неизвестно заранее и ищется вживую каждый кадр
// по «знаковому расстоянию до реального мира». Там — 1500 точек на скелетной модели и сферы глитча; у нас голограмма —
// поверхность из видео без скелета, поэтому то же самое считается попиксельно в шейдере голограммы:
// для каждого её пикселя — расстояние до ближайшей реальной поверхности по карте глубины телефона
// (WebXR Depth Sensing, ARCore), с кольцом выборок вокруг пикселя.
//   реальное ближе голограммы → пиксель закрыт рукой (не рисуется)
//   до CONTACT.clear          → чистое пространство (не рисуется)
//   ещё CONTACT.band          → глитч в цветах выбранного эффекта
// На компьютере и в тестах вместо телефона — «пробник» (?probe=1): виртуальный шар, его глубина пишется в ту же текстуру.
import * as THREE from 'three'

export const CONTACT = { clear: 0.01, band: 0.02 }
/** Толщина предмета за его видимой поверхностью (рука, кисть), м */
const CONTACT_THICK = 0.06

/** Общие для всех материалов голограммы uniform: карта глубины одна на кадр. */
export const contactUniforms = {
  uContactOn: { value: 0 },
  uContactDepth: { value: emptyDepth() as THREE.Texture },
  /** нормированные координаты вида (0..1, начало — левый верх, как в WebXR) → uv карты глубины */
  uContactFromView: { value: new THREE.Matrix4() },
  uContactVp: { value: new THREE.Vector4(0, 0, 1, 1) },
  /** projectionMatrix[0][0], [1][1] камеры, которой рисуется кадр */
  uContactProj: { value: new THREE.Vector2(1, 1) },
  uContactClear: { value: CONTACT.clear },
  uContactBand: { value: CONTACT.band },
}

function emptyDepth(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Float32Array([0]), 1, 1, THREE.RedFormat, THREE.FloatType)
  t.needsUpdate = true
  return t
}

export const CONTACT_VERTEX = /* glsl */ `
  varying float vViewZ;
`

export const CONTACT_GLSL = /* glsl */ `
  uniform float uContactOn;
  uniform sampler2D uContactDepth;
  uniform mat4 uContactFromView;
  uniform vec4 uContactVp;
  uniform vec2 uContactProj;
  uniform float uContactClear, uContactBand;
  varying float vViewZ;

  // глубина реального мира (м) в точке экрана; 0 — неизвестно
  float realDepthAt(vec2 nv) {
    vec4 d = uContactFromView * vec4(nv, 0.0, 1.0);
    vec2 duv = d.xy / d.w;
    if (duv.x < 0.0 || duv.y < 0.0 || duv.x > 1.0 || duv.y > 1.0) return 0.0;
    return textureLod(uContactDepth, duv, 0.0).r;
  }

  // Расстояние (м) от этого пикселя голограммы до ближайшей реальной поверхности рядом; −1 — реальное перед ним.
  float contactDistance() {
    vec2 nv = (gl_FragCoord.xy - uContactVp.xy) / uContactVp.zw;
    nv.y = 1.0 - nv.y;
    float zf = vViewZ;
    float z0 = realDepthAt(nv);
    if (z0 > 0.0 && z0 < zf - 0.003) return -1.0;
    float best = z0 > 0.0 ? z0 - zf : 1e3;
    // кольца выборок: 0,5 и 1 см — чистый зазор (граница включительно: пиксель, до которого предмет «дотягивается»
    // кольцом 1 см, — в зазоре), 1,5–3 см — полоса глитча, сильнее ближе к зазору
    float radii[5] = float[5](uContactClear * 0.5, uContactClear, uContactClear + uContactBand * 0.25, uContactClear + uContactBand * 0.5, uContactClear + uContactBand);
    for (int ring = 0; ring < 5; ring++) {
      float r = radii[ring];
      vec2 off = r / max(zf, 0.05) * 0.5 * uContactProj; // метры на глубине пикселя → доли экрана
      for (int k = 0; k < 8; k++) {
        float a = float(k) * 0.7853982 + float(ring) * 0.3926991;
        float z = realDepthAt(nv + vec2(cos(a), sin(a)) * off);
        if (z <= 0.0) continue;
        float dz = z - zf;
        // карта видит только лицевую сторону предмета: рука или шар продолжаются за ней вглубь (~CONTACT_THICK),
        // поэтому реальное перед пикселем — это рядом по сторонам, а не «в нескольких см спереди»
        dz = dz < 0.0 ? min(0.0, dz + ${CONTACT_THICK.toFixed(3)}) : dz;
        best = min(best, sqrt(r * r + dz * dz));
      }
    }
    return best;
  }
`

/** Каждому материалу голограммы: свои камера и окно вывода — из того, чем рисуется кадр (в AR — камера телефона). */
export function attachContact(material: THREE.ShaderMaterial) {
  Object.assign(material.uniforms, contactUniforms)
  const vp = new THREE.Vector4()
  material.onBeforeRender = (renderer, _scene, camera) => {
    // окно вывода в пикселях буфера (в XR — окно вида телефона), как gl_FragCoord
    renderer.getCurrentViewport(vp)
    contactUniforms.uContactVp.value.copy(vp)
    const e = camera.projectionMatrix.elements
    contactUniforms.uContactProj.value.set(e[0], e[5])
  }
}

// ---------- телефон: карта глубины WebXR (cpu-optimized) ----------

/** Сырые значения карты глубины → метры, построчно сверху, как отдаёт WebXR; 0 — неизвестно. */
export function depthToMeters(data: ArrayBuffer, width: number, height: number, rawToMeters: number, format: string, out?: Float32Array): Float32Array {
  const n = width * height
  const res = out && out.length === n ? out : new Float32Array(n)
  if (format === 'float32') {
    const src = new Float32Array(data, 0, n)
    for (let i = 0; i < n; i++) res[i] = src[i] * rawToMeters
  } else { // luminance-alpha / unsigned-short: 16 бит на точку
    const src = new Uint16Array(data, 0, n)
    for (let i = 0; i < n; i++) res[i] = src[i] * rawToMeters
  }
  return res
}

export const XR_DEPTH_INIT: XRDepthStateInit = {
  usagePreference: ['cpu-optimized'],
  dataFormatPreference: ['luminance-alpha', 'float32'],
}

/** Каждый кадр AR: карта глубины телефона → общая текстура контакта. Нет карты — эффект выключен. */
export class XrDepthFeed {
  private tex?: THREE.DataTexture
  private buf?: Float32Array
  frames = 0

  constructor(private session: XRSession) {}

  get available() { return (this.session as any).enabledFeatures?.includes('depth-sensing') ?? false }

  update(frame: XRFrame, refSpace: XRReferenceSpace) {
    if (!this.available) return void (contactUniforms.uContactOn.value = 0)
    const view = frame.getViewerPose(refSpace)?.views[0]
    let info: XRCPUDepthInformation | null | undefined
    try { info = view ? (frame as any).getDepthInformation(view) : null } catch { info = null }
    if (!info) return void (contactUniforms.uContactOn.value = 0)
    const format = (this.session as any).depthDataFormat ?? 'luminance-alpha'
    this.buf = depthToMeters(info.data, info.width, info.height, info.rawValueToMeters, format, this.buf)
    if (!this.tex || this.tex.image.width !== info.width || this.tex.image.height !== info.height) {
      this.tex?.dispose()
      this.tex = new THREE.DataTexture(this.buf, info.width, info.height, THREE.RedFormat, THREE.FloatType)
      this.tex.minFilter = this.tex.magFilter = THREE.NearestFilter
    } else {
      this.tex.image.data = this.buf
    }
    this.tex.needsUpdate = true
    contactUniforms.uContactDepth.value = this.tex
    contactUniforms.uContactFromView.value.fromArray(info.normDepthBufferFromNormView.matrix)
    contactUniforms.uContactOn.value = 1
    this.frames++
  }

  dispose() {
    this.tex?.dispose()
    contactUniforms.uContactOn.value = 0
  }
}

// ---------- компьютер и тесты: пробник ----------

const probeDepthMaterial = new THREE.ShaderMaterial({
  vertexShader: /* glsl */ `varying float vZ; void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); vZ = -mv.z; gl_Position = projectionMatrix * mv; }`,
  fragmentShader: /* glsl */ `varying float vZ; void main() { gl_FragColor = vec4(vZ, 0.0, 0.0, 1.0); }`,
})

/** Виртуальный «предмет» для проверки касания без телефона: шар, видимый и пишущий свою глубину в карту контакта. */
export class ContactProbe {
  readonly mesh: THREE.Mesh
  private target: THREE.WebGLRenderTarget
  private depthScene = new THREE.Scene()
  private depthMesh: THREE.Mesh
  private clear = new THREE.Color()

  constructor(radius = 0.04) {
    const g = new THREE.SphereGeometry(radius, 32, 16)
    this.mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0xc9b8a6, roughness: 0.7 }))
    this.mesh.name = 'contact-probe'
    this.depthMesh = new THREE.Mesh(g, probeDepthMaterial)
    this.depthScene.add(this.depthMesh)
    this.target = new THREE.WebGLRenderTarget(256, 256, { type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true })
    // нормированные координаты вида (верх — 0) → uv цели отрисовки (низ — 0)
    contactUniforms.uContactFromView.value.set(1, 0, 0, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1)
  }

  /** Перед кадром: глубина шара с той же камеры → карта контакта. */
  update(renderer: THREE.WebGLRenderer, camera: THREE.Camera) {
    const size = renderer.getDrawingBufferSize(new THREE.Vector2())
    const w = 256, h = Math.max(1, Math.round(256 * size.y / Math.max(1, size.x)))
    if (this.target.width !== w || this.target.height !== h) this.target.setSize(w, h)
    this.mesh.updateMatrixWorld()
    this.depthMesh.matrixAutoUpdate = false
    this.depthMesh.matrix.copy(this.mesh.matrixWorld)
    this.depthMesh.matrixWorldNeedsUpdate = true
    const prev = renderer.getRenderTarget()
    const alpha = renderer.getClearAlpha()
    renderer.getClearColor(this.clear)
    renderer.setRenderTarget(this.target)
    renderer.setClearColor(0x000000, 0)
    renderer.clear()
    renderer.render(this.depthScene, camera)
    renderer.setRenderTarget(prev)
    renderer.setClearColor(this.clear, alpha)
    contactUniforms.uContactDepth.value = this.target.texture
    contactUniforms.uContactFromView.value.set(1, 0, 0, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1)
    contactUniforms.uContactOn.value = this.mesh.visible ? 1 : 0
  }

  dispose() {
    this.target.dispose()
    contactUniforms.uContactOn.value = 0
  }
}
