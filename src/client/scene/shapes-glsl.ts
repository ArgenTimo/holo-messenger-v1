// Flat message shapes are signed distance fields (SDF) in the shader: a smooth edge at any size,
// no mask images. A shared chunk for the hologram material and the rays (outline and ray contacts follow the shape).
// The order matches SHAPE_INDEX in shared/manifest.ts. The formulas are Inigo Quilez's classic SDFs.
import { TILE_HEIGHT, TILE_WIDTH } from '../../shared/manifest'

export const SHAPES_GLSL = /* glsl */ `
  float dot2s(vec2 v) { return dot(v, v); }
  float ndots(vec2 a, vec2 b) { return a.x * b.x - a.y * b.y; }

  float sdBoxR(vec2 p, vec2 b, float r) { vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
  float sdHeart(vec2 p) {
    p.x = abs(p.x);
    if (p.y + p.x > 1.0) return sqrt(dot2s(p - vec2(0.25, 0.75))) - sqrt(2.0) / 4.0;
    return sqrt(min(dot2s(p - vec2(0.0, 1.0)), dot2s(p - 0.5 * max(p.x + p.y, 0.0)))) * sign(p.x - p.y);
  }
  float sdStar5(vec2 p, float r, float rf) {
    const vec2 k1 = vec2(0.809016994375, -0.587785252292);
    const vec2 k2 = vec2(-k1.x, k1.y);
    p.x = abs(p.x);
    p -= 2.0 * max(dot(k1, p), 0.0) * k1;
    p -= 2.0 * max(dot(k2, p), 0.0) * k2;
    p.x = abs(p.x);
    p.y -= r;
    vec2 ba = rf * vec2(-k1.y, k1.x) - vec2(0.0, 1.0);
    float h = clamp(dot(p, ba) / dot(ba, ba), 0.0, r);
    return length(p - ba * h) * sign(p.y * ba.x - p.x * ba.y);
  }
  float sdHexagon(vec2 p, float r) {
    const vec3 k = vec3(-0.866025404, 0.5, 0.577350269);
    p = abs(p);
    p -= 2.0 * min(dot(k.xy, p), 0.0) * k.xy;
    p -= vec2(clamp(p.x, -k.z * r, k.z * r), r);
    return length(p) * sign(p.y);
  }
  float sdRhombus(vec2 p, vec2 b) {
    p = abs(p);
    float h = clamp(ndots(b - 2.0 * p, b) / dot(b, b), -1.0, 1.0);
    float d = length(p - 0.5 * b * vec2(1.0 - h, 1.0 + h));
    return d * sign(p.x * b.y + p.y * b.x - b.x * b.y);
  }

  /** Distance to the shape edge in frame-width fractions; < 0 — inside. uv — frame coordinates, y up. */
  float shapeDistance(vec2 uv, int shape) {
    vec2 p = (uv - 0.5) * vec2(1.0, ${(TILE_HEIGHT / TILE_WIDTH).toFixed(6)});
    if (shape == 1) return length(p) - 0.48;                                   // circle
    if (shape == 2) return sdBoxR(p, vec2(0.46), 0.06);                        // square with rounded corners
    if (shape == 3) return sdHeart(p / 0.8 + vec2(0.0, 0.55)) * 0.8;           // heart, point down
    if (shape == 4) return sdStar5(p + vec2(0.0, 0.04), 0.5, 0.45);            // star
    if (shape == 5) return sdHexagon(p.yx, 0.42);                              // hexagon, vertex up
    if (shape == 6) return sdRhombus(p, vec2(0.48, 0.72));                     // rhombus
    return 1.0;
  }

  /** Shape alpha with a soft edge of ~3 tile pixels. */
  float shapeAlpha(vec2 uv, int shape) {
    float e = ${(3 / TILE_WIDTH).toFixed(6)};
    return 1.0 - smoothstep(-e, e, shapeDistance(uv, shape));
  }
`
