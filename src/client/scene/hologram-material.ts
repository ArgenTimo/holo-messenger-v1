// One shader for two places: the sender's preview and the recipient's view (docs/04, docs/07).
// An effect is an id and numbers from the manifest; nothing is baked into the file (decision 1).
import * as THREE from 'three'
import { EFFECT_INDEX, EFFECT_STAGE, effectParam, type Effect, type Stage } from '../../shared/effects'

/** Stage index for the shader: reveal style and frame */
export const STAGE_INDEX: Record<Stage, number> = { coin: 0, pentagram: 1, mist: 2, frost: 3, tesla: 4, pedestal: 5, grid: 6 }
import { BOX_OVAL, SHAPE_INDEX, TILE_HEIGHT, TILE_WIDTH, type Shape, type ShapeView } from '../../shared/manifest'
import { SHAPES_GLSL } from './shapes-glsl'
import { CONTACT_GLSL, CONTACT_VERTEX, attachContact } from './contact'

/** Where the shader takes channels from. atlas — a COLOR|ALPHA|DEPTH bundle. raw — the raw circle clip in the preview: alpha = the stub oval. */
export type SourceKind = 'atlas' | 'raw'

const vertex = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform int uSource;
  uniform int uMode;
  uniform int uShell;
  uniform float uDepthScale;
  uniform vec2 uGridStep;   // grid step in uv
  uniform float uCellM;     // grid step in scene meters
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vNormalW;
  varying float vStretch;   // 0 — true surface, 1 — heavily stretched triangle (depth jump)
  ${CONTACT_VERTEX}

  float depthAt(vec2 uv) { return textureLod(uAtlas, vec2((clamp(uv, 0.0, 1.0).x + 2.0) / 3.0, uv.y), 0.0).r; }

  void main() {
    vUv = uv;
    vec3 p = position;
    vStretch = 0.0;
    if (uMode == 1 && uSource == 0) {
      // volumetric mode: displacement from the DEPTH tile. 0 — near (toward the viewer), 1 — far.
      float d = depthAt(uv);
      float off = (0.5 - d) * uDepthScale;
      // Back shell — a thin layer behind the figure, loosely following its shape: the back does not matter,
      // it only covers the void when seen from the side and is drawn entirely as glitch
      p.z += uShell == 1 ? 0.2 * off - 0.3 * uDepthScale : off;
      // surface steepness: where depth jumps (hand in front of the body, silhouette edge) the grid tears into a "curtain"
      float gx = abs(depthAt(uv + vec2(uGridStep.x, 0.0)) - depthAt(uv - vec2(uGridStep.x, 0.0)));
      float gy = abs(depthAt(uv + vec2(0.0, uGridStep.y)) - depthAt(uv - vec2(0.0, uGridStep.y)));
      float slope = max(gx, gy) * 0.5 * uDepthScale / uCellM;
      vStretch = smoothstep(1.0, 3.5, slope);
    }
    vec4 world = modelMatrix * vec4(p, 1.0);
    vWorldPos = world.xyz;
    vNormalW = normalize(mat3(modelMatrix) * vec3(0.0, 0.0, 1.0));
    vec4 viewPos = viewMatrix * world;
    vViewZ = -viewPos.z; // pixel depth in meters — for contact with real objects (contact.ts)
    gl_Position = projectionMatrix * viewPos;
  }
`

const fragment = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform int uSource;
  uniform int uShell;
  uniform int uShape;     // 0 — silhouette from the atlas (or the stub oval), otherwise a shape — SHAPE_INDEX
  uniform vec3 uView;     // shape: the video under it — offset (x, y) and zoom (z)
  uniform vec4 uCrop;      // raw: uv scale and offset to crop like the worker (cover 512×910)
  uniform vec4 uOval;      // cx, cy, rx, ry
  uniform vec2 uTexel;
  uniform float uTime;
  uniform int uEffect;
  uniform vec3 uTint;
  uniform float uOpacity, uScanDensity, uScanSpeed, uScanStrength, uFlicker, uGlitch, uRim, uChroma, uNoise, uSparks;
  // layers from the holo-effects studio (core/fx/layers.js), moved onto the message plane
  uniform vec3 uTint2;
  uniform float uChar, uCharGlow, uCrackScale, uHeat, uHeatHeight, uDissolve, uFrost, uMetal, uPixel, uPixelPx, uRain, uWobble;
  // reveal: 0 — not visible yet, 1 — fully visible; style follows the effect's stage (STAGE_INDEX)
  uniform float uReveal;
  uniform int uStage;
  uniform int uMode;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vNormalW;
  varying float vStretch;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(float x) { float i = floor(x); float f = fract(x); return mix(hash(vec2(i, 0.0)), hash(vec2(i + 1.0, 0.0)), f * f * (3.0 - 2.0 * f)); }
  // 2D noise and fbm (like the studio core's fxNoise/fxFbm, but on a plane)
  float noise2(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { v += a * noise2(p); p *= 2.03; a *= 0.5; } return v; }
  /** Voronoi: distance to the cell border — cracks in the crust */
  float voronoiEdge(vec2 p) {
    vec2 g = floor(p), f = fract(p);
    float d1 = 8.0, d2 = 8.0;
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
      vec2 o = vec2(float(x), float(y));
      vec2 r = o + vec2(hash(g + o), hash(g + o + 17.3)) - f;
      float d = dot(r, r);
      if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
    }
    return sqrt(d2) - sqrt(d1);
  }
  const float ASPECT = ${(TILE_HEIGHT / TILE_WIDTH).toFixed(6)};

  /** Shape frame (flat mode): each effect stage has its own look. f — 0 at the shape edge, 1 — outside the frame */
  vec4 frameColor(vec2 uv, float f) {
    float t = uTime;
    float inner = 1.0 - f;
    if (uStage == 1) { // fire: flame tongues outward
      float n = fbm(vec2(uv.x * 9.0 + uv.y * 3.0, uv.y * 6.0 - t * 2.2));
      float flame = smoothstep(0.15, 0.95, inner * (0.55 + n));
      vec3 c = mix(uTint2 * 1.6, vec3(1.0, 0.92, 0.55), smoothstep(0.55, 1.0, inner + n * 0.3));
      return vec4(c, flame);
    }
    if (uStage == 2) { // mist: soft glow
      float n = fbm(uv * 6.0 + vec2(t * 0.1, -t * 0.07));
      return vec4(mix(uTint, vec3(1.0), 0.5), inner * inner * (0.35 + 0.5 * n));
    }
    if (uStage == 3) { // ice: crystals
      float v = voronoiEdge(uv * vec2(28.0, 28.0 * ASPECT));
      float spark = step(0.985, hash(floor(uv * 300.0) + floor(t * 6.0)));
      vec3 c = mix(uTint2 * 1.1, vec3(1.0), smoothstep(0.08, 0.0, v) * 0.7) + spark;
      return vec4(c, smoothstep(0.0, 0.35, inner) * 0.95);
    }
    if (uStage == 4) { // electricity: crackling edge
      float crack = smoothstep(0.06, 0.0, abs(noise2(vec2(uv.x * 40.0 + uv.y * 25.0, t * 9.0)) - 0.5));
      float flash = 0.6 + 0.4 * step(0.6, hash(vec2(floor(t * 14.0), 3.0)));
      return vec4(mix(uTint, vec3(1.0), crack) * 1.4 * flash, max(inner * 0.5, crack) * flash);
    }
    if (uStage == 5) { // gold: metallic edge with a running highlight
      float band = smoothstep(0.08, 0.0, abs(fract((uv.x + uv.y * 0.6) * 1.2 - t * 0.25) - 0.5) - 0.42);
      vec3 c = uTint * (0.55 + 0.6 * inner) + vec3(1.0, 0.95, 0.75) * band * 0.9;
      return vec4(c, smoothstep(0.0, 0.25, inner));
    }
    if (uStage == 6) { // digital: pixel blocks
      vec2 cell = floor(uv * vec2(70.0, 70.0 * ASPECT));
      float on = step(0.35, hash(cell + floor(t * 8.0))) * step(0.15, inner);
      return vec4(uTint * 1.3, on * 0.95);
    }
    // hologram: glowing edge with running stripes
    float s = fract(vWorldPos.y * max(uScanDensity, 80.0) + t * 1.5);
    return vec4(uTint * (1.1 + 0.5 * smoothstep(0.3, 0.7, s)), smoothstep(0.0, 0.3, inner) * (0.75 + 0.25 * sin(t * 6.0)));
  }

  vec3 colorAt(vec2 uv) {
    if (uShape > 0) uv = (uv - 0.5) / uView.z + 0.5 - uView.xy; // the shape stays put, the video moves under it
    uv = clamp(uv, 0.0, 1.0);
    if (uSource == 0) return texture2D(uAtlas, vec2(clamp(uv.x, 1.5 * uTexel.x, 1.0 - 1.5 * uTexel.x) / 3.0, uv.y)).rgb;
    vec2 suv = uv * uCrop.xy + uCrop.zw;
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) return vec3(0.0); // "whole frame" margins, as in the worker
    return texture2D(uAtlas, suv).rgb;
  }

  ${SHAPES_GLSL}

  float alphaAt(vec2 uv) {
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
    if (uShape > 0) return shapeAlpha(uv, uShape); // the shape cuts out the whole frame, background included
    if (uSource == 0) {
      // Atlas tiles sit edge to edge: compression and bilinear sampling "leak" across the border,
      // and faint non-zero alpha appears at the mask edges — thin lines along the frame edges.
      // A band at the tile edge counts as empty; sampling stays at least 1.5 texels from the border.
      vec2 edge = 2.0 * uTexel;
      if (uv.x < edge.x || uv.x > 1.0 - edge.x || uv.y < edge.y || uv.y > 1.0 - edge.y) return 0.0;
      float x = clamp(uv.x, 1.5 * uTexel.x, 1.0 - 1.5 * uTexel.x);
      float a = texture2D(uAtlas, vec2((x + 1.0) / 3.0, uv.y)).r;
      return a * smoothstep(0.04, 0.12, a); // residual compression noise → 0
    }
    // the same oval BoxSegmentation draws (uv.y in three goes bottom-up, in the frame top-down; the oval is symmetric)
    vec2 d = (uv - uOval.xy) / uOval.zw;
    float r = length(d);
    float e = 4.0 / (uOval.z * ${TILE_WIDTH.toFixed(1)});
    return clamp((1.0 + e - r) / (2.0 * e), 0.0, 1.0);
  }

  // What the camera never saw (back shell, underside) is not filled in with color — it "glitches":
  // stripes, noise, dropped blocks and tears in the effect's tint. Shape — yes, content — no.
  /** Hologram glitch in the effect's tint: stripes, noise, flicker. Alpha is a multiplier. */
  vec4 glitchColor() {
    float band = floor(vUv.y * 40.0);
    float s = fract(vWorldPos.y * max(uScanDensity, 60.0) * 1.3 + uTime * (uScanSpeed + 0.8));
    float line = smoothstep(0.0, 0.5, s) * smoothstep(1.0, 0.5, s);
    vec3 c = uTint * (0.3 + 0.7 * line) + (hash(vUv * 300.0 + uTime) - 0.5) * 0.3;
    float flick = 0.6 + 0.4 * vnoise(uTime * 13.0 + band);
    return vec4(c * flick, 0.42 * max(uOpacity, 0.5) * flick);
  }

  ${CONTACT_GLSL}
  // Contact glitch (contact.ts): 1 — right at the clear gap around the object, 0 — past the band. Colors follow the chosen effect.
  float gContact = 0.0;
  vec4 contactGlitch(vec4 c) {
    if (gContact <= 0.0) return c;
    float tick = floor(uTime * 14.0);
    float px = uPixelPx > 0.0 ? max(uPixelPx, 4.0) : 5.0; // "Digital" uses its own pixel size
    vec2 blk = floor(gl_FragCoord.xy / px);
    if (hash(blk + tick) < 0.5 * gContact) discard;                                  // blocks drop out
    if (hash(vec2(floor(gl_FragCoord.y / 3.0), tick + 5.0)) < 0.25 * gContact) discard; // rows tear
    vec3 g = mix(uTint, uTint2, hash(blk * 1.7 + tick));
    float edge = smoothstep(0.75, 1.0, gContact); // glowing edge right at the gap
    vec3 col = mix(c.rgb, g * 1.3, 0.65 * gContact) + uTint2 * edge * 0.9;
    return vec4(col, max(c.a, 0.6 * gContact));
  }

  vec4 unseenFill() {
    if (uReveal < 1.0 && vUv.y > uReveal * 1.15 - 0.08) discard; // revealed together with the figure
    float tick = floor(uTime * 14.0);
    float band = floor(vUv.y * 40.0);
    float shift = step(0.78, hash(vec2(band, tick))) * (hash(vec2(tick, band)) - 0.5) * 0.18;
    float a = alphaAt(vUv + vec2(shift, 0.0));
    if (a < 0.02) discard;
    if (hash(floor(vUv * vec2(18.0, 32.0)) + tick) < 0.2) discard;
    vec4 g = glitchColor();
    return vec4(g.rgb, a * g.a);
  }

  void main() {
    // contact with a real object: what it covers and ~1 cm around is not drawn, then a glitch band
    if (uContactOn > 0.5) {
      float cd = contactDistance();
      if (cd <= uContactClear + 1e-4) discard;
      gContact = 1.0 - smoothstep(uContactClear, uContactClear + uContactBand, cd);
    }
    if (uShell == 1 || !gl_FrontFacing) {
      gl_FragColor = contactGlitch(unseenFill());
      #include <colorspace_fragment>
      return;
    }
    vec2 uv = vUv;
    float t = uTime;
    // contact band: rows shift sideways
    if (gContact > 0.0) uv.x += (hash(vec2(floor(gl_FragCoord.y / 4.0), floor(t * 14.0))) - 0.5) * 0.04 * gContact;

    // wobble (ghost): distortion along the height instead of moving vertices
    if (uWobble > 0.0) uv.x += sin(uv.y * 11.0 + t * 1.7) * 0.006 * uWobble;
    // pixelation (digital): flickering blocks
    if (uPixel > 0.0) {
      vec2 q = vec2(max(uPixelPx, 2.0) / ${TILE_WIDTH.toFixed(1)}) * vec2(1.0, 1.0 / ASPECT) * 2.0;
      vec2 blk = floor(uv / q);
      if (hash(blk + floor(t * 10.0)) < uPixel * 0.55) uv = (blk + 0.5) * q;
    }

    // shape: video inside, a band outside — the frame with the stage effect
    if (uShape > 0) {
      float dd = shapeDistance(vUv, uShape);
      if (dd > 0.0) {
        float fw = uStage == 1 ? 0.085 : uStage == 2 ? 0.06 : 0.035; // wider for fire and mist: the flames and haze need room
        if (dd > fw) discard;
        vec4 fc = frameColor(vUv, dd / fw);
        // the frame is revealed together with the message
        if (vUv.y > uReveal * 1.2 - 0.1 && uReveal < 1.0) discard;
        if (fc.a < 0.02) discard;
        gl_FragColor = contactGlitch(vec4(fc.rgb, fc.a * uOpacity));
        #include <colorspace_fragment>
        return;
      }
    }

    // reveal: each stage has its own way
    vec3 revealGlow = vec3(0.0);
    if (uReveal < 1.0) {
      float n = fbm(uv * 5.0 + 3.1);
      if (uStage == 2) { // mist — condenses out of noise
        if (n > uReveal * 1.1) discard;
      } else if (uStage == 4) { // electricity — in flashes
        if (hash(vec2(floor(t * 16.0), 7.0)) > uReveal * 1.3) discard;
        revealGlow = uTint2 * (1.0 - uReveal) * 2.0;
      } else if (uStage == 6) { // digital — from big pixels
        vec2 q = vec2(mix(0.12, 0.004, uReveal)) * vec2(1.0, 1.0 / ASPECT);
        uv = (floor(uv / q) + 0.5) * q;
        if (hash(floor(uv / q) + 1.7) > uReveal * 1.4) discard;
      } else { // bottom-up: hologram with an interference band, fire with a burning edge, ice and gold with their own edge
        float front = uReveal * 1.15 - 0.08 + (uStage == 1 ? (n - 0.5) * 0.14 : 0.0);
        if (uv.y > front) discard;
        float band = 1.0 - smoothstep(0.0, uStage == 1 ? 0.09 : 0.05, front - uv.y);
        vec3 edgeCol = uStage == 1 ? mix(uTint2 * 2.0, vec3(1.0, 0.9, 0.5), band) : uStage == 3 ? vec3(0.9, 0.97, 1.0) * 1.6 : uStage == 5 ? vec3(1.0, 0.92, 0.6) * 1.7 : uTint * 1.8;
        revealGlow = edgeCol * band;
        if (uStage == 0 && band > 0.0) uv.x += (hash(vec2(floor(uv.y * 90.0), floor(t * 20.0))) - 0.5) * 0.05 * band;
      }
    }

    // tears: horizontal shift of stripes
    float band = floor(uv.y * 28.0);
    float tick = floor(uTime * 12.0);
    if (hash(vec2(band, tick)) < uGlitch * 0.35) uv.x += (hash(vec2(tick, band)) - 0.5) * 0.12 * (0.3 + uGlitch);
    if (uEffect == 4) uv.x += (vnoise(uv.y * 40.0 + uTime * 30.0) - 0.5) * 0.004; // vhs: line jitter

    float a = alphaAt(uv);
    if (uEffect == 2) a *= smoothstep(0.15, 0.6, a + (hash(floor(uv * 90.0) + tick) - 0.5) * 0.5); // demon: ragged outline
    if (a < 0.02) discard;

    // dissolve (burn, ash): holes from noise slowly open and close, the edge glows
    float dissolveEdge = 0.0;
    if (uDissolve > 0.0) {
      float n = fbm(uv * vec2(6.0, 6.0 * ASPECT) + vec2(0.0, -t * 0.12));
      float th = uDissolve * (0.22 + 0.12 * sin(t * 0.45));
      if (n < th) discard;
      dissolveEdge = 1.0 - smoothstep(th, th + 0.05, n);
    }

    vec3 col = colorAt(uv);
    if (uChroma > 0.0) {
      col.r = colorAt(uv + vec2(uChroma, 0.0)).r;
      col.b = colorAt(uv - vec2(uChroma, 0.0)).b;
    }
    float lum = dot(col, vec3(0.299, 0.587, 0.114));
    if (uEffect == 0 || uEffect == 1) col = mix(col, vec3(lum), 0.55) * uTint * 1.35;
    else if (uEffect == 2) col = mix(col, vec3(lum), 0.7) * uTint * 1.5;
    else if (uEffect == 3) col = vec3(lum) * uTint * 1.2;
    else if (uEffect == 12 || uEffect == 13) col = mix(col, vec3(lum), 0.6) * uTint * 1.4; // digital, holo rain
    else if (uEffect == 8) col = mix(col, vec3(lum), 0.75) * uTint; // ash — almost colorless
    else col = col * uTint;

    // charring: a noise crust with pulsing smoldering cracks
    if (uChar > 0.0) {
      float crust = smoothstep(uChar - 0.08, uChar + 0.08, 1.0 - fbm(uv * vec2(3.0, 3.0 * ASPECT) + 11.0));
      float crack = smoothstep(0.08, 0.0, voronoiEdge(uv * vec2(1.0, ASPECT) * max(uCrackScale, 2.0)));
      float pulse = 0.65 + 0.35 * sin(t * 5.0 + hash(floor(uv * 20.0)) * 6.0);
      col = mix(col, col * 0.15, crust * 0.85);
      col += uTint2 * crack * crust * uCharGlow * pulse;
    }
    // heat from below
    if (uHeat > 0.0) {
      float h = 1.0 - smoothstep(0.0, max(uHeatHeight, 0.02), uv.y);
      col += uTint2 * h * uHeat * (0.75 + 0.25 * vnoise(t * 7.0 + uv.x * 5.0));
    }
    // frost
    if (uFrost > 0.0) {
      float f = fbm(uv * vec2(14.0, 14.0 * ASPECT));
      float cr = smoothstep(0.06, 0.0, voronoiEdge(uv * vec2(22.0, 22.0 * ASPECT)));
      col = mix(col, uTint2 * 1.1, uFrost * (0.12 + 0.3 * f)); // frost over the picture, not instead of it
      col += vec3(0.9, 0.97, 1.0) * cr * uFrost * 0.22 + step(0.993, hash(floor(uv * 400.0) + floor(t * 4.0))) * uFrost;
    }
    // metal: noise "environment" in world space + a running highlight
    if (uMetal > 0.0) {
      float env = fbm(vec2(uv.x * 3.0 + vWorldPos.x * 2.0, uv.y * 2.0) + t * 0.05);
      float glint = smoothstep(0.06, 0.0, abs(fract((uv.x * 0.7 + uv.y) * 1.3 - t * 0.2) - 0.5) - 0.44);
      float lc = smoothstep(0.08, 0.95, lum); // contrast: the figure must not drown on a light background
      vec3 m = uTint * (0.06 + 0.9 * lc * lc) * (0.65 + 0.45 * env) + uTint2 * glint * 0.5;
      col = mix(col, m, uMetal);
    }
    // holo rain: glowing streaks run down the figure
    if (uRain > 0.0) {
      float colx = floor(uv.x * 70.0);
      float sp = 0.25 + hash(vec2(colx, 1.0)) * 0.6;
      float y = fract(uv.y + t * sp + hash(vec2(colx, 2.0)));
      float streak = smoothstep(0.0, 0.02, y) * (1.0 - smoothstep(0.02, 0.18, y)) * step(0.55, hash(vec2(colx, 3.0)));
      col += uTint2 * streak * uRain * 1.4;
    }
    col += uTint2 * dissolveEdge * 2.2 + revealGlow;

    // scanlines are in world coordinates, not texture coordinates (docs/07)
    float s = fract(vWorldPos.y * uScanDensity + uTime * uScanSpeed);
    float line = smoothstep(0.0, 0.5, s) * smoothstep(1.0, 0.5, s);
    col *= 1.0 - uScanStrength * (1.0 - line);

    // outline from the alpha gradient
    float gx = alphaAt(uv + vec2(uTexel.x * 3.0, 0.0)) - alphaAt(uv - vec2(uTexel.x * 3.0, 0.0));
    float gy = alphaAt(uv + vec2(0.0, uTexel.y * 3.0)) - alphaAt(uv - vec2(0.0, uTexel.y * 3.0));
    float edge = clamp(length(vec2(gx, gy)) * 1.5, 0.0, 1.0);
    col += uTint * edge * uRim;

    // sparks rising (demon)
    if (uSparks > 0.0) {
      vec2 g = vec2(uv.x * 40.0, uv.y * 22.0 - uTime * 3.0);
      vec2 cell = floor(g);
      float h = hash(cell);
      float spark = step(0.93, h) * smoothstep(0.35, 0.0, length(fract(g) - 0.5)) * (1.0 - a * 0.6);
      col += vec3(1.0, 0.55, 0.15) * spark * uSparks * 2.0;
    }

    col += (hash(uv * 512.0 + uTime) - 0.5) * uNoise * 0.35;
    float flick = 1.0 - uFlicker * 0.6 * vnoise(uTime * 9.0);
    float alpha = a * uOpacity * mix(1.0, flick, 0.6);

    // From the front — the true picture. The more the grid is stretched and the further to the side the viewer looks,
    // the more glitch and transparency: a 2.5D shape cannot hold up from the side, and the presentation covers that.
    if (uMode == 1) {
      float side = 1.0 - abs(dot(normalize(vNormalW), normalize(cameraPosition - vWorldPos)));
      float degrade = clamp(vStretch * (0.4 + 1.4 * side) + smoothstep(0.55, 0.97, side) * 0.45, 0.0, 1.0);
      if (degrade > 0.35 && hash(floor(vUv * vec2(48.0, 86.0)) + floor(uTime * 14.0)) < (degrade - 0.35) * 0.6) discard;
      vec4 g = glitchColor();
      col = mix(col, g.rgb, degrade);
      alpha *= 1.0 - 0.7 * degrade;
    }
    gl_FragColor = contactGlitch(vec4(col * flick, alpha));
    #include <colorspace_fragment>
  }
`

export interface HologramUniforms {
  [k: string]: THREE.IUniform
}

export function createHologramMaterial(texture: THREE.Texture, source: SourceKind, mode: 'flat' | 'volumetric', depthScale = 0.35, shell = false): THREE.ShaderMaterial {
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
      uShell: { value: shell ? 1 : 0 },
      uShape: { value: 0 },
      uTint2: { value: new THREE.Color(1, 1, 1) },
      uChar: { value: 0 }, uCharGlow: { value: 0 }, uCrackScale: { value: 0 }, uHeat: { value: 0 }, uHeatHeight: { value: 0 },
      uDissolve: { value: 0 }, uFrost: { value: 0 }, uMetal: { value: 0 }, uPixel: { value: 0 }, uPixelPx: { value: 0 },
      uRain: { value: 0 }, uWobble: { value: 0 },
      uReveal: { value: 1 },
      uStage: { value: 0 },
      uView: { value: new THREE.Vector3(0, 0, 1) },
      uGridStep: { value: new THREE.Vector2(1 / 127, 1 / 227) },
      uCellM: { value: 0.42 / 227 },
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
  attachContact(material) // by default: contact turns on by itself when there is a depth map (AR) or the probe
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
  const t2 = p.tint2 ?? p.tint
  ;(u.uTint2.value as THREE.Color).setRGB(t2[0], t2[1], t2[2])
  u.uChar.value = effectParam(p, 'char'); u.uCharGlow.value = effectParam(p, 'char_glow'); u.uCrackScale.value = effectParam(p, 'crack_scale')
  u.uHeat.value = effectParam(p, 'heat'); u.uHeatHeight.value = effectParam(p, 'heat_height')
  u.uDissolve.value = effectParam(p, 'dissolve'); u.uFrost.value = effectParam(p, 'frost'); u.uMetal.value = effectParam(p, 'metal')
  u.uPixel.value = effectParam(p, 'pixel'); u.uPixelPx.value = effectParam(p, 'pixel_px')
  u.uRain.value = effectParam(p, 'rain'); u.uWobble.value = effectParam(p, 'wobble')
  u.uStage.value = STAGE_INDEX[EFFECT_STAGE[effect.id]]
}

/**
 * The raw circle clip is cropped the same way as in the worker (pipeline.frameFilter): zoom 0 — whole frame (fit, margins),
 * 1 — fill (crop the edges), in between — by a power curve.
 */
export function setRawCrop(material: THREE.ShaderMaterial, videoW: number, videoH: number, zoom = 0) {
  const contain = Math.min(TILE_WIDTH / videoW, TILE_HEIGHT / videoH)
  const cover = Math.max(TILE_WIDTH / videoW, TILE_HEIGHT / videoH)
  const s = contain * (cover / contain) ** Math.min(1, Math.max(0, zoom))
  const sx = TILE_WIDTH / (videoW * s), sy = TILE_HEIGHT / (videoH * s) // fraction of the video per tile width/height
  ;(material.uniforms.uCrop.value as THREE.Vector4).set(sx, sy, 0.5 - sx / 2, 0.5 - sy / 2)
}

export function setShape(material: THREE.ShaderMaterial, shape: Shape | undefined) {
  material.uniforms.uShape.value = SHAPE_INDEX[shape ?? 'silhouette']
}

export function setShapeView(material: THREE.ShaderMaterial, v: ShapeView | undefined) {
  ;(material.uniforms.uView.value as THREE.Vector3).set(v?.x ?? 0, v?.y ?? 0, v?.zoom ?? 1)
}
