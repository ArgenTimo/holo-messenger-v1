import '../net' // первым: заголовок для ngrok на всех запросах
import * as THREE from 'three'
import { frameDone } from './frame-hook'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { parseManifest, FutureVersionError, type Manifest } from '../../shared/manifest'
import { addLights } from '../scene/hologram-scene'
import { Player } from './player'
import { arSupported, startAr, type ArHandle } from './ar'
import { renderStill, toBase64, videoAt } from '../scene/still'
import { DemoRecorder, type DemoResult } from './demo-recorder'
import { startCameraMode, type CameraModeHandle } from './camera-mode'
import { ArCapture } from './ar-capture'
import { ContactProbe } from '../scene/contact'
import { t as tr, setText, setAria, setRaw, applyDom, onLang, type I18nKey } from '../i18n'
import { initTheme, mountPrefs } from '../ui/prefs'

initTheme()
applyDom()
mountPrefs(document.getElementById('prefs')!)

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const token = document.querySelector<HTMLMetaElement>('meta[name="holo-token"]')?.content ?? location.pathname.split('/').pop() ?? ''
const api = (f: string) => `/api/v1/bundles/${token}/${f}`
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const setState = (s: string) => { document.body.dataset.state = s }

// Хуки для проверок: состояние сцены, плеер, камера (tests/e2e)
// ?debug=1 — состояние AR на экране телефона (там нет консоли)
const debugBox = new URLSearchParams(location.search).has('debug') ? Object.assign(document.createElement('pre'), { id: 'debug' }) : null
if (debugBox) document.body.append(debugBox)
const debugInfo: Record<string, unknown> = {}
function showDebug(info: Record<string, unknown>) {
  if (!debugBox) return
  Object.assign(debugInfo, info)
  debugBox.textContent = Object.entries(debugInfo).map(([k, v]) => `${k}: ${v}`).join('\n')
}
// Телефон сам присылает короткий снимок: ошибки, видео, шейдеры (iPhone у знакомых: видно «только это»)
const reported = new Set<string>()
function report(kind: string, info: Record<string, unknown>) {
  const key = kind + JSON.stringify(info)
  if (reported.has(key) || reported.size > 20) return
  reported.add(key)
  const body = JSON.stringify({ kind, token, info }).slice(0, 3800)
  void fetch('/api/v1/client-log', { method: 'POST', body, keepalive: true }).catch(() => {})
}
addEventListener('error', (e) => report('error', { msg: String(e.message).slice(0, 300), at: `${e.filename?.split('/').pop()}:${e.lineno}` }))
addEventListener('unhandledrejection', (e) => report('rejection', { msg: String((e.reason as Error)?.message ?? e.reason).slice(0, 300) }))
function snapshot(): Record<string, unknown> {
  const v = player?.video
  const gl = renderer?.getContext()
  const dbg = gl?.getExtension('WEBGL_debug_renderer_info')
  return {
    state: document.body.dataset.state, mode: hooks.mode ?? '—',
    video: v ? `rs=${v.readyState} ${v.videoWidth}×${v.videoHeight} t=${v.currentTime.toFixed(2)} ${v.paused ? 'пауза' : 'идёт'}${v.error ? ` ошибка ${v.error.code}` : ''}` : '—',
    audio: player?.audio ? player.audio.ctx.state : '—',
    frames: hooks.frames ?? 0,
    play: hooks.playError ?? 'ок',
    shader: hooks.shaderError ?? 'ок',
    gl: gl ? `${gl.getParameter(gl.VERSION)} | ${dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '?'}` : '—',
    screen: `${innerWidth}×${innerHeight}@${devicePixelRatio}`,
  }
}

// Без консоли на телефоне: раз в полсекунды — что с видео, звуком и сценой (?debug=1)
if (debugBox) setInterval(() => showDebug(snapshot()), 500)
const hooks: Record<string, unknown> = {}
;(window as any).__holo = hooks
// Проверка захвата AR без настоящего WebXR (tests/e2e/ar-capture.e2e.ts)
hooks.ArCapture = ArCapture

function splash(key: I18nKey, opts: { reply?: boolean; progress?: number; vars?: Record<string, string | number> } = {}) {
  setText($('splash-status'), key, opts.vars)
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
        if (e instanceof FutureVersionError) splash('view.future', { reply: true })
        else splash('view.broken', { reply: true })
        setState('error')
        return null
      }
    }
    const body = await res.json().catch(() => ({}))
    if (res.status === 409) {
      splash('view.preparing', { progress: (body.progress ?? 0) * 0.5, vars: { p: Math.round((body.progress ?? 0) * 100) } })
      setState('waiting')
      await new Promise((r) => setTimeout(r, 2000))
      continue
    }
    splash(res.status === 410 ? 'view.failed' : 'view.notFound', { reply: true })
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
let cameraMode: CameraModeHandle | null = null
let recorder: DemoRecorder | null = null
let recTimer = 0

function bindPanel() {
  const v = player.video
  const btnPlay = $<HTMLButtonElement>('btn-play')
  const seek = $<HTMLInputElement>('seek')
  let dragging = false
  btnPlay.onclick = () => void Promise.resolve(player.toggle()).catch((e) => { hooks.playError = `${e?.name}: ${e?.message}`; report('play', { msg: hooks.playError }) })
  $('btn-back5').onclick = () => player.step(-1)
  $('btn-fwd5').onclick = () => player.step(1)
  seek.oninput = () => { dragging = true; player.seek(Number(seek.value) * player.duration) }
  seek.onchange = () => { dragging = false }
  const sync = () => {
    btnPlay.textContent = player.playing ? '⏸' : '▶'
    setAria(btnPlay, player.playing ? 'panel.pause' : 'panel.play')
    $('time').textContent = fmt(v.currentTime)
    if (!dragging) seek.value = String(v.currentTime / player.duration)
    // ошибка (нет WebGL) — конечное состояние: запоздалое событие pause от остановки видео её не перекрывает
    if (document.body.dataset.state !== 'error') setState(player.playing ? 'playing' : v.ended ? 'ended' : 'paused')
  }
  for (const ev of ['play', 'pause', 'timeupdate', 'seeked', 'ended']) v.addEventListener(ev, sync)
  v.addEventListener('error', () => { hooks.videoError = v.error?.code ?? -1; showDebug({ video: `ошибка ${v.error?.code}: ${v.error?.message ?? ''}` }); report('video', { code: v.error?.code, msg: v.error?.message }) })
  // «Записать ответ» появляется сама, без выхода из AR вручную (docs/06)
  v.addEventListener('ended', () => {
    // во время записи демо — по кругу и без карточки: ролик короче видео, которое снимают
    if (recorder?.active) { player.seek(0); void player.play(); return }
    $('end-card').hidden = false
  })
  v.addEventListener('play', () => { $('end-card').hidden = true })
  $('btn-replay').onclick = () => { player.seek(0); void player.play() }
  $('btn-replace').onclick = () => ar?.replace()
  $('btn-rec').onclick = () => void toggleRecording()
  bindFit()
  // пробел на компьютере — старт/пауза (на кнопке и в поле пробел делает своё — не дублируем)
  addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.repeat || $('overlay').hidden) return
    if ((e.target as HTMLElement).closest?.('button, a, input, select, textarea')) return
    e.preventDefault()
    void Promise.resolve(player.toggle()).catch(() => {})
  })
  // подъём, который выбрал отправитель; получатель может поправить в «Размер»
  applyFit({ lift: player.manifest.geometry.lift_m ?? 0 })
  $('btn-camera').onclick = () => void toggleCamera()
  $('rec-close').onclick = () => { $('rec-sheet').hidden = true }
  $('btn-exit').onclick = () => { if (ar) ar.end(); else exitFallback() }
  sync()
}

let fallback: { scene: THREE.Scene; camera: THREE.PerspectiveCamera; controls: OrbitControls; resize: () => void } | undefined
// ?probe=1 — проверить глитч касания без телефона: шар ходит сквозь голограмму, как рука в AR
let probe: { p: ContactProbe; auto: boolean } | undefined

function startFallback() {
  // Запасной путь: то же сообщение в обычном 3D, орбита пальцем. Без извинений и объяснений (docs/06).
  const canvas = $<HTMLCanvasElement>('stage')
  canvas.hidden = false
  if (fallback) return runFallback()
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
  const resize = () => { if (cameraMode) return; renderer.setSize(innerWidth, innerHeight, false); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix() }
  addEventListener('resize', resize)
  fallback = { scene, camera, controls, resize }
  if (new URLSearchParams(location.search).has('probe')) {
    probe = { p: new ContactProbe(0.04), auto: true }
    scene.add(probe.p.mesh)
    hooks.probe = {
      mesh: probe.p.mesh,
      set: (x: number, y: number, z: number) => { probe!.auto = false; probe!.p.mesh.position.set(x, y, z) },
      hide: () => { probe!.auto = false; probe!.p.mesh.visible = false },
      show: () => { probe!.p.mesh.visible = true },
    }
  }
  player.holo.startIntro(performance.now() / 1000) // сцена эффекта прорисовывается, фигура появляется
  runFallback()
}

function runFallback() {
  const { scene, camera, controls, resize } = fallback!
  scene.add(player.holo.root)
  controls.enabled = true
  resize()
  Object.assign(hooks, { scene, camera, controls, mode: 'fallback' })
  renderer.setAnimationLoop(() => {
    controls.update()
    camera.updateMatrixWorld()
    player.frame(performance.now() / 1000, camera)
    if (probe) {
      if (probe.auto) {
        const s = performance.now() / 1000, h = player.manifest.geometry.world_height_m
        // входит в голограмму и выходит: касание видно там, где шар пересекает её поверхность
        probe.p.mesh.position.set(Math.sin(s * 0.5) * h * 0.3, h * 0.62 + Math.sin(s * 0.31) * h * 0.1, 0.02 + Math.sin(s * 0.8) * 0.06)
      }
      probe.p.update(renderer, camera)
    }
    renderer.render(scene, camera)
    frameDone()
    hooks.frames = ((hooks.frames as number) ?? 0) + 1
    hooks.firstFrameAt ??= performance.now()
  })
  $('btn-replace').hidden = true
  $('btn-camera').hidden = false
  setText($('btn-camera'), 'panel.camera')
  if (!player.playing) setState('paused')
}

// ---------- масштаб и подъём над проектором ----------
function applyFit(next: { scale?: number; lift?: number }) {
  player.holo.setFit(next)
  $<HTMLInputElement>('fit-scale').value = String(player.holo.fit.scale)
  $<HTMLInputElement>('fit-lift').value = String(player.holo.fit.lift)
}

function bindFit() {
  const btn = $('btn-fit')
  btn.onclick = () => {
    const open = $('fit-row').hidden
    $('fit-row').hidden = !open
    btn.setAttribute('aria-expanded', String(open))
  }
  $<HTMLInputElement>('fit-scale').oninput = (e) => applyFit({ scale: Number((e.target as HTMLInputElement).value) })
  $<HTMLInputElement>('fit-lift').oninput = (e) => applyFit({ lift: Number((e.target as HTMLInputElement).value) })
  $('fit-reset').onclick = () => applyFit({ scale: 1, lift: 0 })

  // Жесты (слой включается в AR после постановки): два пальца — щипок, один — вверх/вниз
  const layer = $('gestures')
  const pts = new Map<number, { x: number; y: number }>()
  let start: { dist: number; scale: number; y: number; lift: number } | null = null
  const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y) }
  const midY = () => [...pts.values()].reduce((s, p) => s + p.y, 0) / pts.size
  const restart = () => { start = pts.size ? { dist: pts.size > 1 ? dist() : 0, scale: player.holo.fit.scale, y: midY(), lift: player.holo.fit.lift } : null }
  layer.addEventListener('pointerdown', (e) => { layer.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); restart() })
  layer.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId) || !start) return
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
    // вверх по экрану — выше над проектором; полэкрана ≈ 0,5 м
    const lift = start.lift + ((start.y - midY()) / innerHeight) * 1.0
    if (pts.size > 1 && start.dist > 0) applyFit({ scale: start.scale * (dist() / start.dist), lift })
    else applyFit({ lift })
  })
  const up = (e: PointerEvent) => { pts.delete(e.pointerId); restart() }
  layer.addEventListener('pointerup', up)
  layer.addEventListener('pointercancel', up)
}

// ---------- режим «Камера» (камера фоном, гироскоп) ----------
async function toggleCamera() {
  const btn = $<HTMLButtonElement>('btn-camera')
  btn.disabled = true
  try {
    if (cameraMode) {
      cameraMode.stop()
      cameraMode = null
      startFallback()
      return
    }
    renderer.setAnimationLoop(null)
    fallback!.controls.enabled = false
    try {
      cameraMode = await startCameraMode(renderer, player, hooks)
      player.holo.startIntro(performance.now() / 1000)
      setRaw(btn, '3D')
    } catch (e) {
      startFallback()
      if ((e as Error).name === 'NotAllowedError') showSheet('demo.cameraFailed', 'demo.cameraAllow')
      else showSheet('demo.cameraFailed', { raw: (e as Error).message })
    }
  } finally {
    btn.disabled = false
  }
}

// ---------- запись демо ----------
function showSheet(title: I18nKey, note: I18nKey | { raw: string }, result?: DemoResult, vars?: Record<string, string | number>) {
  setText($('rec-title'), title)
  if (typeof note === 'string') setText($('rec-note'), note, vars); else setRaw($('rec-note'), note.raw)
  const share = $<HTMLButtonElement>('rec-share')
  const save = $<HTMLAnchorElement>('rec-save')
  share.hidden = save.hidden = !result
  if (result) {
    if (save.href) URL.revokeObjectURL(save.href)
    save.href = URL.createObjectURL(result.blob)
    save.download = result.file.name
    share.hidden = !(navigator.canShare?.({ files: [result.file] }))
    share.onclick = () => void navigator.share({ files: [result.file], title: tr('sent.shareTitle') }).catch(() => {})
  }
  $('end-card').hidden = true
  $('rec-sheet').hidden = false
}

/** Приложение в магазинах (сервер кладёт <meta name="holo-app">): кнопки магазинов, на Android — «Открыть в приложении» */
function showAppPromo() {
  const raw = document.querySelector<HTMLMetaElement>('meta[name="holo-app"]')?.content
  if (!raw) return
  let app: { ios?: string; android?: string; androidPackage?: string }
  try { app = JSON.parse(raw) } catch { return }
  const ua = navigator.userAgent
  const ios = /iPhone|iPad|iPod/.test(ua), android = /Android/.test(ua)
  const set = (id: string, href?: string) => { if (href && /^https:\/\//.test(href)) { $<HTMLAnchorElement>(id).href = href; $(id).hidden = false } }
  // своя платформа — её магазин; на компьютере — оба
  if (!android) set('app-ios', app.ios)
  if (!ios) set('app-android', app.android)
  // Android: страница уже открыта в браузере — сама в приложение не перейдёт; intent откроет приложение, нет его — магазин
  if (android && app.androidPackage && /^[\w.]+$/.test(app.androidPackage)) {
    const fallback = encodeURIComponent(app.android || location.href)
    $<HTMLAnchorElement>('app-open').href = `intent://${location.host}${location.pathname}#Intent;scheme=https;package=${app.androidPackage};S.browser_fallback_url=${fallback};end`
    $('app-open').hidden = false
  }
  $('app-promo').hidden = $('app-ios').hidden && $('app-android').hidden && $('app-open').hidden
}

function publicHost(): string {
  const base = document.querySelector<HTMLMetaElement>('meta[name="holo-public"]')?.content
  let host = location.host
  try { if (base) host = new URL(base).host } catch { /* битый адрес — останется текущий */ }
  hooks.watermarkUrl = host
  return host
}

async function toggleRecording() {
  const btn = $<HTMLButtonElement>('btn-rec')
  if (recorder?.active) {
    clearInterval(recTimer)
    btn.disabled = true
    if (ar?.capture) ar.capture.active = false
    const result = await recorder.stop()
    recorder = null
    btn.disabled = false
    btn.setAttribute('aria-pressed', 'false')
    setText(btn, 'panel.rec')
    document.body.dataset.rec = 'off'
    hooks.lastRecording = result.blob
    showSheet('demo.ready', result.withMic ? 'demo.withMic' : 'demo.noMic', result, { s: Math.round(result.seconds) })
    return
  }
  let canvas: HTMLCanvasElement
  if (ar) {
    if (!ar.capture) {
      showSheet('demo.arUnavailable', 'demo.arUnavailableText')
      return
    }
    ar.capture.active = true
    canvas = ar.capture.canvas
  } else {
    canvas = $<HTMLCanvasElement>('stage')
  }
  $('rec-sheet').hidden = true
  $('end-card').hidden = true
  // подпись в углу ролика: по ней в соцсетях находят сервис — публичный адрес (как в ссылках), не домашний
  recorder = new DemoRecorder(player.audio!, { title: tr('sent.shareTitle'), url: publicHost() })
  btn.disabled = true
  try {
    await recorder.start(canvas)
  } catch (e) {
    recorder = null
    if (ar?.capture) ar.capture.active = false
    btn.disabled = false
    showSheet('demo.notStarted', { raw: (e as Error).message })
    return
  }
  btn.disabled = false
  btn.setAttribute('aria-pressed', 'true')
  document.body.dataset.rec = 'on'
  const t0 = performance.now()
  const tick = () => { setRaw(btn, `■ ${fmt((performance.now() - t0) / 1000)}`) }
  tick()
  recTimer = window.setInterval(tick, 500)
}

function showSplashAgain() {
  $('stage').hidden = true
  $('overlay').hidden = true
  $('ar-hint').hidden = true
  $('screen-splash').hidden = false
  // после выхода из AR — заметный путь к ответу (docs/06, петля возврата)
  $('splash-reply').hidden = false
  setText($('splash-reply'), 'view.reply')
  setState('splash')
}

function exitFallback() {
  if (recorder?.active) void toggleRecording()
  cameraMode?.stop()
  cameraMode = null
  player.pause()
  renderer.setAnimationLoop(null)
  showSplashAgain()
}

async function view() {
  hooks.viewClickedAt = performance.now()
  player.prime() // до первого await — пока касание ещё «живое» для iOS
  $('screen-splash').hidden = true
  $('overlay').hidden = false
  await player.initAudio()
  if (!renderer) {
    try {
      renderer = new THREE.WebGLRenderer({ canvas: $<HTMLCanvasElement>('stage'), antialias: true, alpha: true })
    } catch (e) {
      // браузер отключил 3D (сбой GPU-процесса, старый драйвер): иначе — звук без картинки и ни слова почему
      report('webgl', { msg: String((e as Error)?.message).slice(0, 200) })
      player.pause()
      $('overlay').hidden = true
      $('screen-splash').hidden = false
      $('btn-view').hidden = true // повторное нажатие ничего не изменит
      splash('view.noWebgl', { reply: true })
      setState('error')
      return
    }
    // шейдер не собрался (iPhone: другой компилятор) — голограммы нет, а остальная сцена есть; узнать об этом иначе нельзя
    renderer.debug.onShaderError = (gl, program, vs, fs) => {
      const log = [gl.getProgramInfoLog(program), gl.getShaderInfoLog(vs), gl.getShaderInfoLog(fs)].filter(Boolean).join(' | ').slice(0, 1500)
      hooks.shaderError = log || 'неизвестно'
      console.error('[holo] шейдер:', log)
      report('shader', { log })
    }
    setTimeout(() => report('snapshot', snapshot()), 6000)
  }
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  hooks.renderer = renderer
  if (await arSupported()) {
    ar = await startAr(renderer, player, $('overlay'), {
      onEnd: () => { if (recorder?.active) void toggleRecording(); ar = null; $('gestures').hidden = true; showSplashAgain() },
      onSearching: () => { $('ar-hint').hidden = false; $('gestures').hidden = true; $<HTMLButtonElement>('btn-play').disabled = true; setState('ar-searching') },
      onPlaced: () => { player.holo.startIntro(performance.now() / 1000); $('ar-hint').hidden = true; $('gestures').hidden = false; $<HTMLButtonElement>('btn-play').disabled = false; setState('paused') },
      onFirstFrame: () => { hooks.firstFrameAt = performance.now() },
      onDebug: debugBox ? showDebug : undefined,
    })
    if (ar) {
      hooks.mode = 'ar'
      $('btn-replace').hidden = false
      $('btn-camera').hidden = true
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
  splash('view.loadingMsg', { progress: 0.5 })
  let src: string
  try {
    src = await prefetchAtlas(manifest.atlas.url, 5e6)
  } catch {
    splash('view.loadFailed', { reply: true })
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
  splash('view.loaded', { progress: 1 })
  showAppPromo()
  $('splash-once').hidden = !manifest.once
  // «Голограмма от Анны» — если отправитель назвался; текстом, не разметкой
  if (manifest.sender_name) {
    const name = manifest.sender_name
    setText($('splash-title'), 'view.from', { name })
    // и во вкладке — после перевода страницы (onLang зовётся и при смене языка)
    onLang(() => { document.title = tr('view.from', { name }) })
  }
  const btn = $<HTMLButtonElement>('btn-view')
  btn.disabled = false
  btn.onclick = () => void view()
  setState('splash')
}

void main()
