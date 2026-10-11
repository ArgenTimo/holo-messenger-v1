// Effect particles (like particles in the holo-effects studio): embers, smoke, snow, sparks, dust, pixels, ash, flame.
// The vertex shader computes everything from time and the particle index — no CPU. A particle is born at a random point
// of the frame and is visible only where the person (atlas mask) or the shape is: so embers fly off the figure, not the frame.
import * as THREE from 'three'
import { PARTICLE_LOOKS } from '../../shared/effects'
import { SHAPES_GLSL } from './shapes-glsl'

const COUNT = 300

/** Look → [life s, size m, start color, end color, blending] */
const LOOK: Record<string, { life: number; size: number; c1: number; c2: number; additive: boolean }> = {
  embers: { life: 1.8, size: 0.006, c1: 0xffd36b, c2: 0xff2a00, additive: true },
  smoke: { life: 3.0, size: 0.06, c1: 0x4a4440, c2: 0x9a948e, additive: false },
  snow: { life: 4.0, size: 0.004, c1: 0xffffff, c2: 0xdbeeff, additive: false },
  sparks: { life: 0.8, size: 0.004, c1: 0xf2f8ff, c2: 0x7aa8ff, additive: true },
  dust: { life: 2.6, size: 0.003, c1: 0xfff2b0, c2: 0xffb000, additive: true },
  pixels: { life: 1.4, size: 0.007, c1: 0xb7ff3d, c2: 0x1f8f3a, additive: true },
  ash: { life: 3.2, size: 0.005, c1: 0xcfcfcf, c2: 0x6a6a6a, additive: false },
  flame: { life: 0.7, size: 0.022, c1: 0xffcf4a, c2: 0xff3a00, additive: true },
}

const vertex = /* glsl */ `
  attribute float aSeed;
  uniform sampler2D uAtlas;
  uniform float uTime, uRate, uLife, uSize, uReveal, uViewportH, uMsgScale;
  uniform vec3 uMsgCenter;
  uniform vec2 uMsgSize;
  uniform int uLook, uShape;
  varying float vAge;
  varying float vVisible;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  ${SHAPES_GLSL}
  float inside(vec2 uv) {
    if (uv.x < 0.02 || uv.x > 0.98 || uv.y < 0.02 || uv.y > 0.98) return 0.0;
    if (uShape > 0) return shapeAlpha(uv, uShape);
    return textureLod(uAtlas, vec2((uv.x + 1.0) / 3.0, uv.y), 0.0).r;
  }

  void main() {
    float t = uTime + aSeed * uLife;
    float cycle = floor(t / uLife);
    float age = fract(t / uLife);
    vAge = age;
    vec2 o = vec2(hash(vec2(aSeed, cycle)), hash(vec2(cycle, aSeed + 3.7)));
    // snow and pixels fall from the top of the whole area; the rest comes from the figure
    bool fromTop = uLook == 3 || uLook == 6;
    vec2 ouv = fromTop ? vec2(o.x, 1.05) : o;
    float alive = step(hash(vec2(aSeed, 9.1)), uRate) * step(0.001, uReveal);
    float vis = fromTop ? alive : alive * step(0.5, inside(ouv));
    vec3 p = uMsgCenter + vec3((ouv - 0.5) * uMsgSize, 0.0) * uMsgScale;
    float s = age * uLife; // seconds since birth
    vec3 drift = vec3(sin(s * 2.0 + aSeed * 30.0), 0.0, cos(s * 1.7 + aSeed * 20.0));
    if (uLook == 1) p += vec3(0.0, 0.12 * s, 0.0) + drift * 0.012 * s;                 // embers: up, swirling
    else if (uLook == 2) p += vec3(0.0, 0.06 * s, 0.0) + drift * 0.02 * s;             // smoke: slowly up
    else if (uLook == 3) p += vec3(0.0, -0.08 * s, 0.0) + drift * 0.01 * s;            // snow: down
    else if (uLook == 4) { vec3 v = normalize(vec3(o.x - 0.5, 0.6, o.y - 0.5)) * 0.35; p += v * s + vec3(0.0, -0.5 * s * s, 0.0); } // sparks
    else if (uLook == 5) p += drift * 0.008 * s + vec3(0.0, 0.01 * s, 0.0);            // dust
    else if (uLook == 6) p += vec3(0.0, -0.3 * s, 0.0);                                // pixels: falling
    else if (uLook == 7) p += vec3(0.0, 0.05 * s, 0.0) + drift * 0.015 * s;            // ash
    else if (uLook == 8) p += vec3(0.0, 0.25 * s, 0.0) + drift * 0.006 * s;            // flame
    vVisible = vis;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float grow = uLook == 2 ? 1.0 + 2.0 * age : uLook == 8 ? 1.0 - 0.7 * age : 1.0;
    gl_PointSize = vis * uSize * uMsgScale * grow * projectionMatrix[1][1] * uViewportH * 0.5 / max(-mv.z, 0.05);
    gl_Position = projectionMatrix * mv;
  }
`

const fragment = /* glsl */ `
  uniform vec3 uC1, uC2;
  uniform float uOpacity;
  uniform int uLook;
  varying float vAge;
  varying float vVisible;
  void main() {
    if (vVisible < 0.5) discard;
    vec2 q = gl_PointCoord - 0.5;
    float shape = uLook == 6 ? step(max(abs(q.x), abs(q.y)), 0.42) : smoothstep(0.5, 0.0, length(q));
    float fade = smoothstep(0.0, 0.12, vAge) * (1.0 - smoothstep(0.6, 1.0, vAge));
    vec3 c = mix(uC1, uC2, vAge);
    gl_FragColor = vec4(c, shape * fade * uOpacity);
    #include <colorspace_fragment>
  }
`

export function createParticles(atlas: THREE.Texture, lookIndex: number, rate: number, size: [number, number]): THREE.Points | null {
  const look = PARTICLE_LOOKS[Math.round(lookIndex)]
  if (!look || look === 'none' || rate <= 0) return null
  const spec = LOOK[look]
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(COUNT * 3), 3))
  g.setAttribute('aSeed', new THREE.Float32BufferAttribute(Float32Array.from({ length: COUNT }, (_, i) => (i * 0.6180339887) % 1), 1))
  const m = new THREE.ShaderMaterial({
    vertexShader: vertex,
    fragmentShader: fragment,
    transparent: true,
    depthWrite: false,
    blending: spec.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    uniforms: {
      uAtlas: { value: atlas },
      uTime: { value: 0 }, uRate: { value: rate }, uLife: { value: spec.life }, uSize: { value: spec.size },
      uReveal: { value: 1 }, uViewportH: { value: 800 }, uMsgScale: { value: 1 },
      uMsgCenter: { value: new THREE.Vector3() }, uMsgSize: { value: new THREE.Vector2(...size) },
      uLook: { value: PARTICLE_LOOKS.indexOf(look) }, uShape: { value: 0 },
      uC1: { value: new THREE.Color(spec.c1) }, uC2: { value: new THREE.Color(spec.c2) },
      uOpacity: { value: look === 'smoke' ? 0.35 : 0.95 },
    },
  })
  const pts = new THREE.Points(g, m)
  pts.name = `particles-${look}`
  pts.frustumCulled = false
  pts.renderOrder = 4
  // frame height in pixels — for point size in meters
  pts.onBeforeRender = (renderer) => {
    const v = new THREE.Vector2()
    renderer.getDrawingBufferSize(v)
    m.uniforms.uViewportH.value = v.y
  }
  return pts
}
