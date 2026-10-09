// Лучи проектора: от линзы к краям силуэта, случайные, короткоживущие. Связывают монетку с фигурой,
// как конус, но «живые». Конец луча ищет шейдер: от середины кадра по случайному направлению по маске
// до последней точки силуэта — луч касается края фигуры, а не рамки кадра. В объёмном режиме — с глубиной.
// Форма — крест из двух плоскостей вдоль луча: без расчётов ориентации к зрителю (решение 3).
import * as THREE from 'three'
import { SHAPES_GLSL } from './shapes-glsl'

export const RAY_COUNT = 14

const vertex = /* glsl */ `
  attribute float aRay;
  attribute float aAlong;   // 0 — у линзы, 1 — на краю фигуры
  attribute float aSide;    // -1 / 1 — сторона ленты
  attribute float aPlane;   // 0 / 1 — две перпендикулярные ленты
  uniform sampler2D uAtlas;
  uniform float uTime;
  uniform vec3 uStart;      // линза, в координатах корня голограммы
  uniform vec3 uMsgCenter;  // центр сообщения, там же
  uniform float uMsgScale;
  uniform vec2 uMsgSize;    // ширина и высота сообщения без масштаба, м
  uniform int uMode;
  uniform float uDepthScale;
  uniform int uShape;
  uniform float uArc;       // 1 — молнии (электричество): излом и вспышки
  varying float vAlong;
  varying float vIntensity;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  ${SHAPES_GLSL}
  float alphaAt(vec2 uv) {
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 0.0;
    if (uShape > 0) return shapeAlpha(uv, uShape); // лучи касаются края формы
    return textureLod(uAtlas, vec2((uv.x + 1.0) / 3.0, uv.y), 0.0).r;
  }
  float depthAt(vec2 uv) { return textureLod(uAtlas, vec2((uv.x + 2.0) / 3.0, uv.y), 0.0).r; }

  void main() {
    vAlong = aAlong;
    // у каждого луча своя длина жизни и фаза; в новой жизни — новое направление
    float life = 0.35 + 0.8 * hash(vec2(aRay, 1.3));
    float t = (uTime + hash(vec2(aRay, 7.1)) * life) / life;
    float cycle = floor(t);
    float f = fract(t);
    float ang = 6.2831853 * hash(vec2(aRay, cycle));
    // направление в метрах → в uv (кадр вытянут по вертикали)
    vec2 dirUv = vec2(cos(ang) / uMsgSize.x, sin(ang) / uMsgSize.y);
    dirUv /= max(abs(dirUv.x), abs(dirUv.y));
    vec2 c = vec2(0.5, 0.5);
    vec2 edge = c;
    float found = 0.0;
    for (int k = 1; k <= 40; k++) {
      vec2 uv = c + dirUv * 0.5 * float(k) / 40.0;
      if (alphaAt(uv) > 0.5) { edge = uv; found = 1.0; }
    }
    vec3 end = vec3((edge - 0.5) * uMsgSize, 0.0);
    if (uMode == 1) end.z = (0.5 - depthAt(edge)) * uDepthScale;
    end = uMsgCenter + end * uMsgScale;

    vec3 dir = normalize(end - uStart);
    vec3 side = normalize(abs(dir.y) > 0.99 ? vec3(1.0, 0.0, 0.0) : cross(dir, vec3(0.0, 1.0, 0.0)));
    vec3 perp = aPlane < 0.5 ? side : normalize(cross(dir, side));
    float width = mix(0.0004, 0.0011, aAlong);
    vec3 p = mix(uStart, end, aAlong) + perp * aSide * width;
    if (uArc > 0.0) {
      // молния: излом по длине, меняется много раз в секунду; концы на месте
      float tick = floor(uTime * 18.0);
      float k = floor(aAlong * 7.0);
      vec3 jag = (side * (hash(vec2(k, tick + aRay)) - 0.5) + vec3(0.0, hash(vec2(tick, k + aRay)) - 0.5, 0.0)) * 0.035 * sin(3.14159 * aAlong);
      p += jag * uArc;
    }
    // вспыхивает и гаснет за жизнь; не у всех лучей одинаковая яркость
    vIntensity = found * sin(3.14159 * f) * (0.45 + 0.55 * hash(vec2(aRay, cycle + 0.5)));
    if (uArc > 0.0) vIntensity = found * step(0.55, hash(vec2(aRay, floor(uTime * 12.0)))) * 1.6; // вспышки
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`

const fragment = /* glsl */ `
  uniform vec3 uTint;
  uniform float uOpacity;
  varying float vAlong;
  varying float vIntensity;
  void main() {
    // ярче у линзы и в точке касания фигуры
    float glow = 0.25 + 0.45 * (1.0 - vAlong) + 0.7 * smoothstep(0.85, 1.0, vAlong);
    gl_FragColor = vec4(uTint * glow, 1.0) * vIntensity * uOpacity;
  }
`

export function createRays(atlas: THREE.Texture, opts: { mode: 'flat' | 'volumetric'; depthScale: number; size: [number, number]; start: THREE.Vector3; tint: THREE.Color; opacity: number }): THREE.Mesh {
  const ray: number[] = [], along: number[] = [], side: number[] = [], plane: number[] = [], index: number[] = []
  for (let r = 0; r < RAY_COUNT; r++) {
    for (let pl = 0; pl < 2; pl++) {
      const base = ray.length
      for (const [a, s] of [[0, -1], [0, 1], [1, -1], [1, 1]]) {
        ray.push(r); along.push(a); side.push(s); plane.push(pl)
      }
      index.push(base, base + 2, base + 1, base + 1, base + 2, base + 3)
    }
  }
  const g = new THREE.BufferGeometry()
  // position нужна three для bounding; сама позиция считается в шейдере
  g.setAttribute('position', new THREE.Float32BufferAttribute(new Array(ray.length * 3).fill(0), 3))
  g.setAttribute('aRay', new THREE.Float32BufferAttribute(ray, 1))
  g.setAttribute('aAlong', new THREE.Float32BufferAttribute(along, 1))
  g.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1))
  g.setAttribute('aPlane', new THREE.Float32BufferAttribute(plane, 1))
  g.setIndex(index)
  const mat = new THREE.ShaderMaterial({
    vertexShader: vertex,
    fragmentShader: fragment,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uAtlas: { value: atlas },
      uTime: { value: 0 },
      uStart: { value: opts.start.clone() },
      uMsgCenter: { value: new THREE.Vector3() },
      uMsgScale: { value: 1 },
      uMsgSize: { value: new THREE.Vector2(...opts.size) },
      uMode: { value: opts.mode === 'volumetric' ? 1 : 0 },
      uDepthScale: { value: opts.depthScale },
      uShape: { value: 0 },
      uArc: { value: 0 },
      uTint: { value: opts.tint },
      uOpacity: { value: opts.opacity },
    },
  })
  const mesh = new THREE.Mesh(g, mat)
  mesh.name = 'rays'
  mesh.frustumCulled = false // вершины двигает шейдер
  mesh.renderOrder = 3
  return mesh
}
