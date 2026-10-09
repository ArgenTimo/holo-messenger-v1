import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { parseManifest, FutureVersionError, type Manifest } from '../../shared/manifest'
import { addLights } from '../scene/hologram-scene'
import { Player } from './player'
import { arSupported, startAr, type ArHandle } from './ar'
import { renderStill, toBase64, videoAt } from '../scene/still'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const token = document.querySelector<HTMLMetaElement>('meta[name="holo-token"]')?.content ?? location.pathname.split('/').pop() ?? ''
const api = (f: string) => `/api/v1/bundles/${token}/${f}`
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const setState = (s: string) => { document.body.dataset.state = s }

// Хуки для проверок: состояние сцены, плеер, камера (tests/e2e)
const hooks: Record<string, unknown> = {}
;(window as any).__holo = hooks

function splash(text: string, opts: { reply?: boolean; progress?: number } = {}) {
  $('splash-status').textContent = text
  $('splash-reply').hidden = !opts.reply
  if (opts.progress !== undefined) $('splash-progress').style.width = `${Math.round(opts.progress * 100)}%`
}

// ---------- 1. Манифест и бандл, пока человек читает заставку ----------
async function loadManifest(): Promise<Manifest | null> {
  for (;;) {
    const res = await fetch(api('manifest.json'))
    if (res.status === 200) {
      try {
        return parseManifest(await res.json())
      } catch (e) {
        if (e instanceof FutureVersionError) splash('Это сообщение из будущей версии. Обновите страницу чуть позже — мы уже обновляемся.', { reply: true })
        else splash('Сообщение повреждено и не открывается.', { reply: true })
        setState('error')
        return null
      }
    }
    const body = await res.json().catch(() => ({}))
    if (res.status === 409) {
      splash(`Сообщение ещё готовится — ${Math.round((body.progress ?? 0) * 100)}%`, { progress: (body.progress ?? 0) * 0.5 })
      setState('waiting')
      await new Promise((r) => setTimeout(r, 2000))
      continue
    }
    splash(res.status === 410 ? 'Это сообщение не удалось обработать.' : 'Сообщение не найдено или уже удалено.', { reply: true })
    setState('error')
    return null
  }
}

async function prefetchAtlas(url: string, total: number): Promise<string> {
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`атлас: ${res.status}`)
  const len = Number(res.headers.get('content-length')) || total
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let got = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    got += value.length
    $('splash-progress').style.width = `${Math.round(50 + 50 * Math.min(1, got / len))}%`
  }
  return URL.createObjectURL(new Blob(chunks as BlobPart[], { type: 'video/mp4' }))
}

// ---------- 2. Сцена и управление ----------
let player: Player
let renderer: THREE.WebGLRenderer
let ar: ArHandle | null = null

function bindPanel() {
  const v = player.video
  const btnPlay = $<HTMLButtonElement>('btn-play')
  const seek = $<HTMLInputElement>('seek')
  let dragging = false
  btnPlay.onclick = () => void player.toggle()
  $('btn-back5').onclick = () => player.step(-1)
  $('btn-fwd5').onclick = () => player.step(1)
  seek.oninput = () => { dragging = true; player.seek(Number(seek.value) * player.duration) }
  seek.onchange = () => { dragging = false }
  const sync = () => {
    btnPlay.textContent = player.playing ? '⏸' : '▶'
    btnPlay.setAttribute('aria-label', player.playing ? 'Пауза' : 'Старт')
    $('time').textContent = fmt(v.currentTime)
    if (!dragging) seek.value = String(v.currentTime / player.duration)
    setState(player.playing ? 'playing' : v.ended ? 'ended' : 'paused')
  }
  for (const ev of ['play', 'pause', 'timeupdate', 'seeked', 'ended']) v.addEventListener(ev, sync)
  // «Записать ответ» появляется сама, без выхода из AR вручную (docs/06)
  v.addEventListener('ended', () => { $('end-card').hidden = false })
  v.addEventListener('play', () => { $('end-card').hidden = true })
  $('btn-replay').onclick = () => { player.seek(0); void player.play() }
  $('btn-replace').onclick = () => ar?.replace()
  $('btn-exit').onclick = () => { if (ar) ar.end(); else exitFallback() }
  sync()
}

function startFallback() {
  // Запасной путь: то же сообщение в обычном 3D, орбита пальцем. Без извинений и объяснений (docs/06).
  const canvas = $<HTMLCanvasElement>('stage')
  canvas.hidden = false
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0x07090d)
  addLights(scene)
  const floor = new THREE.Mesh(new THREE.CircleGeometry(0.6, 64), new THREE.MeshStandardMaterial({ color: 0x15191f, roughness: 0.9 }))
  floor.rotation.x = -Math.PI / 2
  scene.add(floor)
  scene.add(player.holo.root)
  const h = player.manifest.geometry.world_height_m
  const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.01, 50)
  camera.position.set(0, h * 0.7, Math.max(0.6, h * 2.1))
  const controls = new OrbitControls(camera, canvas)
  controls.target.set(0, h * 0.55, 0)
  controls.enableDamping = true
  controls.minDistance = 0.25
  controls.maxDistance = 6
  controls.maxPolarAngle = Math.PI * 0.495
  controls.update()
  const resize = () => { renderer.setSize(innerWidth, innerHeight, false); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix() }
  addEventListener('resize', resize)
  resize()
  Object.assign(hooks, { scene, camera, controls, mode: 'fallback' })
  renderer.setAnimationLoop(() => {
    controls.update()
    camera.updateMatrixWorld()
    player.frame(performance.now() / 1000, camera)
    renderer.render(scene, camera)
    hooks.frames = ((hooks.frames as number) ?? 0) + 1
    hooks.firstFrameAt ??= performance.now()
  })
  $('btn-replace').hidden = true
  setState('paused')
}

function showSplashAgain() {
  $('stage').hidden = true
  $('overlay').hidden = true
  $('ar-hint').hidden = true
  $('screen-splash').hidden = false
  // после выхода из AR — заметный путь к ответу (docs/06, петля возврата)
  $('splash-reply').hidden = false
  $('splash-reply').textContent = 'Записать ответ'
  setState('splash')
}

function exitFallback() {
  player.pause()
  renderer.setAnimationLoop(null)
  showSplashAgain()
}

async function view() {
  hooks.viewClickedAt = performance.now()
  $('screen-splash').hidden = true
  $('overlay').hidden = false
  await player.initAudio()
  renderer ??= new THREE.WebGLRenderer({ canvas: $<HTMLCanvasElement>('stage'), antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  hooks.renderer = renderer
  if (await arSupported()) {
    ar = await startAr(renderer, player, $('overlay'), {
      onEnd: () => { ar = null; showSplashAgain() },
      onSearching: () => { $('ar-hint').hidden = false; $<HTMLButtonElement>('btn-play').disabled = true; setState('ar-searching') },
      onPlaced: () => { $('ar-hint').hidden = true; $<HTMLButtonElement>('btn-play').disabled = false; setState('paused') },
      onFirstFrame: () => { hooks.firstFrameAt = performance.now() },
    })
    if (ar) {
      hooks.mode = 'ar'
      $('btn-replace').hidden = false
      return
    }
  }
  startFallback()
}

async function main() {
  setState('loading')
  const manifest = await loadManifest()
  if (!manifest) return
  hooks.manifest = manifest
  splash('Загружаем сообщение…', { progress: 0.5 })
  let src: string
  try {
    src = await prefetchAtlas(manifest.atlas.url, 5e6)
  } catch {
    splash('Не удалось загрузить сообщение. Проверьте связь и обновите страницу.', { reply: true })
    setState('error')
    return
  }
  player = new Player(manifest, src)
  hooks.player = player
  // Сверка с превью студии (S4): тот же кадр, тот же шейдер, та же рамка
  hooks.still = async (t: number) => {
    await videoAt(player.video, t)
    return toBase64(renderStill(renderer, player.holo.material, manifest.geometry.world_height_m, t))
  }
  bindPanel()
  splash('Сообщение загружено', { progress: 1 })
  const btn = $<HTMLButtonElement>('btn-view')
  btn.disabled = false
  btn.onclick = () => void view()
  setState('splash')
}

void main()
