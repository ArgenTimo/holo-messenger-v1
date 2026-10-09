// Режим «Камера»: задняя камера телефона — фон сцены, голограмма стоит в пространстве по гироскопу.
// Это 3DoF: повороты телефона голограмма «держит», шаги — нет. Работает везде, где есть камера,
// в том числе на iPhone, где WebXR-AR в Safari нет. Запись демо в этом режиме — просто холст.
import * as THREE from 'three'
import { frameDone } from './frame-hook'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { Player } from './player'
import { addLights, messageCenterY } from '../scene/hologram-scene'

export interface CameraModeHandle { stop(): void; readonly camera: THREE.PerspectiveCamera }

function backgroundQuad(texture: THREE.Texture): THREE.Mesh {
  // полноэкранный прямоугольник с кадрированием «cover», рисуется первым и без глубины
  const mat = new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false,
    uniforms: { uTex: { value: texture }, uScale: { value: new THREE.Vector2(1, 1) } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy * 2.0, 0.0, 1.0); }',
    fragmentShader: `uniform sampler2D uTex; uniform vec2 uScale; varying vec2 vUv;
      void main(){ gl_FragColor = texture2D(uTex, (vUv - 0.5) * uScale + 0.5);
      #include <colorspace_fragment>
      }`,
  })
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat)
  m.frustumCulled = false
  m.renderOrder = -10
  return m
}

// Ориентация устройства → кватернион камеры (как в бывшем DeviceOrientationControls из three)
const zee = new THREE.Vector3(0, 0, 1)
const qScreen = new THREE.Quaternion()
const qWorld = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5)) // камера смотрит из задней стороны, а не вверх
function orientationQuaternion(out: THREE.Quaternion, alpha: number, beta: number, gamma: number, screenAngle: number) {
  out.setFromEuler(new THREE.Euler(beta, alpha, -gamma, 'YXZ'))
  out.multiply(qWorld)
  out.multiply(qScreen.setFromAxisAngle(zee, -screenAngle))
}

export async function startCameraMode(renderer: THREE.WebGLRenderer, player: Player, hooks: Record<string, unknown>): Promise<CameraModeHandle> {
  // Разрешение на гироскоп в iOS спрашивается только из жеста — до любого await
  const orientPermission: Promise<string> | undefined = (DeviceOrientationEvent as any).requestPermission?.()
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
  const video = document.createElement('video')
  video.srcObject = stream
  video.muted = true
  video.playsInline = true
  await video.play()
  const camTex = new THREE.VideoTexture(video)
  camTex.colorSpace = THREE.SRGBColorSpace

  const scene = new THREE.Scene()
  addLights(scene)
  const bg = backgroundQuad(camTex)
  scene.add(bg)
  const h = player.manifest.geometry.world_height_m
  // голограмма ниже глаз и впереди — как на столе перед человеком
  const root = player.holo.root
  root.position.set(0, -0.45, -0.9)
  root.quaternion.identity()
  scene.add(root)

  const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.01, 50)
  camera.position.set(0, 0, 0)

  // Гироскоп. «Начало» — ориентация в момент включения: человек смотрит вдоль −Z, туда и стоит голограмма.
  let gyro = false
  let alpha0: number | undefined
  const onOrient = (e: DeviceOrientationEvent) => {
    if (e.alpha == null || e.beta == null || e.gamma == null) return
    gyro = true
    const rad = THREE.MathUtils.degToRad
    alpha0 ??= e.alpha
    const angle = rad((screen.orientation?.angle ?? (window as any).orientation ?? 0) as number)
    orientationQuaternion(camera.quaternion, rad(e.alpha - alpha0), rad(e.beta), rad(e.gamma), angle)
  }
  void orientPermission?.catch(() => 'denied')
  addEventListener('deviceorientation', onOrient)

  // Без гироскопа (компьютер) — пальцем/мышью вокруг голограммы
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.target.set(0, root.position.y + messageCenterY(h), root.position.z)
  controls.enablePan = false
  controls.update()

  const resize = () => {
    renderer.setSize(innerWidth, innerHeight, false)
    camera.aspect = innerWidth / innerHeight
    camera.updateProjectionMatrix()
    const va = (video.videoWidth || 16) / (video.videoHeight || 9)
    const sa = innerWidth / innerHeight
    ;(bg.material as THREE.ShaderMaterial).uniforms.uScale.value.set(sa > va ? 1 : sa / va, sa > va ? va / sa : 1)
  }
  addEventListener('resize', resize)
  video.addEventListener('resize', resize)
  resize()

  hooks.mode = 'camera'
  hooks.cameraFrames = 0
  Object.assign(hooks, { camera, controls })
  renderer.setAnimationLoop(() => {
    controls.enabled = !gyro
    if (!gyro) controls.update()
    camera.updateMatrixWorld()
    player.frame(performance.now() / 1000, camera)
    renderer.render(scene, camera)
    frameDone()
    hooks.frames = ((hooks.frames as number) ?? 0) + 1
    hooks.cameraFrames = ((hooks.cameraFrames as number) ?? 0) + 1
  })

  return {
    camera,
    stop() {
      renderer.setAnimationLoop(null)
      removeEventListener('deviceorientation', onOrient)
      removeEventListener('resize', resize)
      controls.dispose()
      stream.getTracks().forEach((t) => t.stop())
      camTex.dispose()
      scene.remove(root)
      root.position.set(0, 0, 0)
    },
  }
}
