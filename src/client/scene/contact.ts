// Contact glitch: a hand or object enters the hologram — ~1 cm of clear space around it, then 1–2 cm of glitch.
// The idea comes from holo-web (decision 0028, shared/src/contact.ts): contact is not known in advance and is found live every frame
// from the "signed distance to the real world". There it is 1500 points on a skeletal model and glitch spheres; our hologram is
// a surface from video without a skeleton, so the same thing is computed per pixel in the hologram shader:
// for each of its pixels — the distance to the nearest real surface from the phone's depth map
// (WebXR Depth Sensing, ARCore), with a ring of samples around the pixel.
//   real surface closer than the hologram → the pixel is covered by the hand (not drawn)
//   up to CONTACT.clear              → clear space (not drawn)
//   another CONTACT.band             → glitch in the chosen effect's colors
// On a computer and in tests the phone is replaced by a "probe" (?probe=1): a virtual ball whose depth is written to the same texture.
import * as THREE from 'three'

export const CONTACT = { clear: 0.01, band: 0.02 }
/** Object thickness behind its visible surface (arm, hand), m */
const CONTACT_THICK = 0.06

/** Uniforms shared by all hologram materials: one depth map per frame. */
export const contactUniforms = {
  uContactOn: { value: 0 },
  uContactDepth: { value: emptyDepth() as THREE.Texture },
  /** normalized view coordinates (0..1, origin top-left as in WebXR) → depth map uv */
  uContactFromView: { value: new THREE.Matrix4() },
  uContactVp: { value: new THREE.Vector4(0, 0, 1, 1) },
  /** projectionMatrix[0][0], [1][1] of the camera that renders the frame */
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

  // real-world depth (m) at a screen point; 0 — unknown
  float realDepthAt(vec2 nv) {
    vec4 d = uContactFromView * vec4(nv, 0.0, 1.0);
    vec2 duv = d.xy / d.w;
    if (duv.x < 0.0 || duv.y < 0.0 || duv.x > 1.0 || duv.y > 1.0) return 0.0;
    return textureLod(uContactDepth, duv, 0.0).r;
  }

  // Distance (m) from this hologram pixel to the nearest real surface nearby; −1 — something real is in front of it.
  float contactDistance() {
    vec2 nv = (gl_FragCoord.xy - uContactVp.xy) / uContactVp.zw;
    nv.y = 1.0 - nv.y;
    float zf = vViewZ;
    float z0 = realDepthAt(nv);
    if (z0 > 0.0 && z0 < zf - 0.003) return -1.0;
    float best = z0 > 0.0 ? z0 - zf : 1e3;
    // sample rings: 0.5 and 1 cm — the clear gap (border inclusive: a pixel the object "reaches"
    // with the 1 cm ring is in the gap), 1.5–3 cm — the glitch band, stronger closer to the gap
    float radii[5] = float[5](uContactClear * 0.5, uContactClear, uContactClear + uContactBand * 0.25, uContactClear + uContactBand * 0.5, uContactClear + uContactBand);
    for (int ring = 0; ring < 5; ring++) {
      float r = radii[ring];
      vec2 off = r / max(zf, 0.05) * 0.5 * uContactProj; // meters at the pixel's depth → screen fractions
      for (int k = 0; k < 8; k++) {
        float a = float(k) * 0.7853982 + float(ring) * 0.3926991;
        float z = realDepthAt(nv + vec2(cos(a), sin(a)) * off);
        if (z <= 0.0) continue;
        float dz = z - zf;
        // the map only sees the front of an object: a hand or ball continues behind it (~CONTACT_THICK),
        // so "real in front of the pixel" means nearby to the sides, not "a few cm in front"
        dz = dz < 0.0 ? min(0.0, dz + ${CONTACT_THICK.toFixed(3)}) : dz;
        best = min(best, sqrt(r * r + dz * dz));
      }
    }
    return best;
  }
`

/** Per hologram material: its own camera and viewport — from whatever renders the frame (in AR — the phone camera). */
export function attachContact(material: THREE.ShaderMaterial) {
  Object.assign(material.uniforms, contactUniforms)
  const vp = new THREE.Vector4()
  material.onBeforeRender = (renderer, _scene, camera) => {
    // viewport in buffer pixels (in XR — the phone's view viewport), like gl_FragCoord
    renderer.getCurrentViewport(vp)
    contactUniforms.uContactVp.value.copy(vp)
    const e = camera.projectionMatrix.elements
    contactUniforms.uContactProj.value.set(e[0], e[5])
  }
}

// ---------- phone: WebXR depth map (cpu-optimized) ----------

/** Raw depth map values → meters, rows from the top as WebXR provides them; 0 — unknown. */
export function depthToMeters(data: ArrayBuffer, width: number, height: number, rawToMeters: number, format: string, out?: Float32Array): Float32Array {
  const n = width * height
  const res = out && out.length === n ? out : new Float32Array(n)
  if (format === 'float32') {
    const src = new Float32Array(data, 0, n)
    for (let i = 0; i < n; i++) res[i] = src[i] * rawToMeters
  } else { // luminance-alpha / unsigned-short: 16 bits per point
    const src = new Uint16Array(data, 0, n)
    for (let i = 0; i < n; i++) res[i] = src[i] * rawToMeters
  }
  return res
}

export const XR_DEPTH_INIT: XRDepthStateInit = {
  usagePreference: ['cpu-optimized'],
  dataFormatPreference: ['luminance-alpha', 'float32'],
}

/** Every AR frame: the phone's depth map → the shared contact texture. No map — the effect is off. */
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

// ---------- computer and tests: probe ----------

const probeDepthMaterial = new THREE.ShaderMaterial({
  vertexShader: /* glsl */ `varying float vZ; void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); vZ = -mv.z; gl_Position = projectionMatrix * mv; }`,
  fragmentShader: /* glsl */ `varying float vZ; void main() { gl_FragColor = vec4(vZ, 0.0, 0.0, 1.0); }`,
})

/** A virtual "object" for checking contact without a phone: a ball that is visible and writes its depth to the contact map. */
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
    // normalized view coordinates (top — 0) → render target uv (bottom — 0)
    contactUniforms.uContactFromView.value.set(1, 0, 0, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1)
  }

  /** Before a frame: the ball's depth from the same camera → contact map. */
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
