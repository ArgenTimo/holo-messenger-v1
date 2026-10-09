// Один шейдер на два места: превью у отправителя и просмотр у получателя (docs/04, docs/07).
// Эффект — идентификатор и числа из манифеста; в файл ничего не запекается (решение 1).
import * as THREE from 'three'
import { EFFECT_INDEX, type Effect } from '../../shared/effects'
import { BOX_OVAL, TILE_HEIGHT, TILE_WIDTH } from '../../shared/manifest'

/** Откуда шейдер берёт каналы. atlas — бандл COLOR|ALPHA|DEPTH. raw — сырой кружок в превью: альфа = овал заглушки. */
export type SourceKind = 'atlas' | 'raw'

const vertex = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform int uSource;
  uniform int uMode;
  uniform float uDepthScale;
  varying vec2 vUv;
  varying vec3 vWorldPos;

  void main() {
    vUv = uv;
    vec3 p = position;
    if (uMode == 1 && uSource == 0) {
      // объёмный режим: смещение по тайлу DEPTH. 0 — near (к зрителю), 1 — far.
      float d = textureLod(uAtlas, vec2((uv.x + 2.0) / 3.0, uv.y), 0.0).r;
      p.z += (0.5 - d) * uDepthScale;
    }
    vec4 world = modelMatrix * vec4(p, 1.0);
    vWorldPos = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

const fragment = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform int uSource;
  uniform vec4 uCrop;      // raw: масштаб и сдвиг uv, чтобы кадрировать как воркер (cover 512×910)
  uniform vec4 uOval;      // cx, cy, rx, ry
  uniform vec2 uTexel;
  uniform float uTime;
  uniform int uEffect;
  uniform vec3 uTint;
  uniform float uOpacity, uScanDensity, uScanSpeed, uScanStrength, uFlicker, uGlitch, uRim, uChroma, uNoise, uSparks;
  varying vec2 vUv;
  varying vec3 vWorldPos;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(float x) { float i = floor(x); float f = fract(x); return mix(hash(vec2(i, 0.0)), hash(vec2(i + 1.0, 0.0)), f * f * (3.0 - 2.0 * f)); }

  vec3 colorAt(vec2 uv) {
    uv = clamp(uv, 0.0, 1.0);
    if (uSource == 0) return texture2D(uAtlas, vec2(uv.x / 3.0, uv.y)).rgb;
    return texture2D(uAtlas, uv * uCrop.xy + uCrop.zw).rgb;
  }

  float alphaAt(vec2 uv) {
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
    if (uSource == 0) return texture2D(uAtlas, vec2((uv.x + 1.0) / 3.0, uv.y)).r;
    // тот же овал, что рисует BoxSegmentation (uv.y в three снизу вверх, в кадре — сверху вниз; овал симметричен)
    vec2 d = (uv - uOval.xy) / uOval.zw;
    float r = length(d);
    float e = 4.0 / (uOval.z * ${TILE_WIDTH.toFixed(1)});
    return clamp((1.0 + e - r) / (2.0 * e), 0.0, 1.0);
  }

  void main() {
    vec2 uv = vUv;

    // срывы: горизонтальный сдвиг полос
    float band = floor(uv.y * 28.0);
    float tick = floor(uTime * 12.0);
    if (hash(vec2(band, tick)) < uGlitch * 0.35) uv.x += (hash(vec2(tick, band)) - 0.5) * 0.12 * (0.3 + uGlitch);
    if (uEffect == 4) uv.x += (vnoise(uv.y * 40.0 + uTime * 30.0) - 0.5) * 0.004; // vhs: дрожание строк

    float a = alphaAt(uv);
    if (uEffect == 2) a *= smoothstep(0.15, 0.6, a + (hash(floor(uv * 90.0) + tick) - 0.5) * 0.5); // демон: рваный контур
    if (a < 0.02) discard;

    vec3 col = colorAt(uv);
    if (uChroma > 0.0) {
      col.r = colorAt(uv + vec2(uChroma, 0.0)).r;
      col.b = colorAt(uv - vec2(uChroma, 0.0)).b;
    }
    float lum = dot(col, vec3(0.299, 0.587, 0.114));
    if (uEffect == 0 || uEffect == 1) col = mix(col, vec3(lum), 0.55) * uTint * 1.35;
    else if (uEffect == 2) col = mix(col, vec3(lum), 0.7) * uTint * 1.5;
    else if (uEffect == 3) col = vec3(lum) * uTint * 1.2;
    else col = col * uTint;

    // полосы развёртки — в мировых координатах, не в текстурных (docs/07)
    float s = fract(vWorldPos.y * uScanDensity + uTime * uScanSpeed);
    float line = smoothstep(0.0, 0.5, s) * smoothstep(1.0, 0.5, s);
    col *= 1.0 - uScanStrength * (1.0 - line);

    // контур из градиента альфы
    float gx = alphaAt(uv + vec2(uTexel.x * 3.0, 0.0)) - alphaAt(uv - vec2(uTexel.x * 3.0, 0.0));
    float gy = alphaAt(uv + vec2(0.0, uTexel.y * 3.0)) - alphaAt(uv - vec2(0.0, uTexel.y * 3.0));
    float edge = clamp(length(vec2(gx, gy)) * 1.5, 0.0, 1.0);
    col += uTint * edge * uRim;

    // искры вверх (демон)
    if (uSparks > 0.0) {
      vec2 g = vec2(uv.x * 40.0, uv.y * 22.0 - uTime * 3.0);
      vec2 cell = floor(g);
      float h = hash(cell);
      float spark = step(0.93, h) * smoothstep(0.35, 0.0, length(fract(g) - 0.5)) * (1.0 - a * 0.6);
      col += vec3(1.0, 0.55, 0.15) * spark * uSparks * 2.0;
    }

    col += (hash(uv * 512.0 + uTime) - 0.5) * uNoise * 0.35;
    float flick = 1.0 - uFlicker * 0.6 * vnoise(uTime * 9.0);
    gl_FragColor = vec4(col * flick, a * uOpacity * mix(1.0, flick, 0.6));
    #include <colorspace_fragment>
  }
`

export interface HologramUniforms {
  [k: string]: THREE.IUniform
}

export function createHologramMaterial(texture: THREE.Texture, source: SourceKind, mode: 'flat' | 'volumetric', depthScale = 0.35): THREE.ShaderMaterial {
  const { cx, cy, rx, ry } = BOX_OVAL
  const material = new THREE.ShaderMaterial({
    vertexShader: vertex,
    fragmentShader: fragment,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uAtlas: { value: texture },
      uSource: { value: source === 'atlas' ? 0 : 1 },
      uMode: { value: mode === 'volumetric' ? 1 : 0 },
      uDepthScale: { value: depthScale },
      uCrop: { value: new THREE.Vector4(1, 1, 0, 0) },
      uOval: { value: new THREE.Vector4(cx, 1 - cy, rx, ry) },
      uTexel: { value: new THREE.Vector2(1 / TILE_WIDTH, 1 / TILE_HEIGHT) },
      uTime: { value: 0 },
      uEffect: { value: 0 },
      uTint: { value: new THREE.Color(1, 1, 1) },
      uOpacity: { value: 1 }, uScanDensity: { value: 0 }, uScanSpeed: { value: 0 }, uScanStrength: { value: 0 },
      uFlicker: { value: 0 }, uGlitch: { value: 0 }, uRim: { value: 0 }, uChroma: { value: 0 }, uNoise: { value: 0 }, uSparks: { value: 0 },
    },
  })
  return material
}

export function setEffect(material: THREE.ShaderMaterial, effect: Effect) {
  const u = material.uniforms
  const p = effect.params
  u.uEffect.value = EFFECT_INDEX[effect.id]
  ;(u.uTint.value as THREE.Color).setRGB(p.tint[0], p.tint[1], p.tint[2])
  u.uOpacity.value = p.opacity
  u.uScanDensity.value = p.scanline_density
  u.uScanSpeed.value = p.scanline_speed
  u.uScanStrength.value = p.scanline_strength
  u.uFlicker.value = p.flicker
  u.uGlitch.value = p.glitch_rate
  u.uRim.value = p.rim
  u.uChroma.value = p.chroma_shift
  u.uNoise.value = p.noise
  u.uSparks.value = p.sparks
}

/** Сырой кружок: кадрируем «cover» в 512×910 так же, как воркер (scale increase + crop по центру). */
export function setRawCrop(material: THREE.ShaderMaterial, videoW: number, videoH: number) {
  const target = TILE_WIDTH / TILE_HEIGHT
  const src = videoW / videoH
  const sx = src > target ? target / src : 1
  const sy = src > target ? 1 : src / target
  ;(material.uniforms.uCrop.value as THREE.Vector4).set(sx, sy, (1 - sx) / 2, (1 - sy) / 2)
}
