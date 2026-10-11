import { inApp } from '../net' // first: the ngrok header on every request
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
// Inside the app (?app=1, src/client/net.ts) the app shell has its own close, reply and store — the web chrome steps aside
if (inApp) document.documentElement.classList.add('in-app')
else mountPrefs(document.getElementById('prefs')!)

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const token = document.querySelector<HTMLMetaElement>('meta[name="holo-token"]')?.content ?? location.pathname.split('/').pop() ?? ''
const api = (f: string) => `/api/v1/bundles/${token}/${f}`
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
const setState = (s: string) => { document.body.dataset.state = s }
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

// Icons: SVG, not glyphs — "⏸" turned into a thin "▮" in some fonts
const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>',
  sound: '<svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  muted: '<svg viewBox="0 0 24 24"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 9.5l5 5M21.5 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
}

// Hooks for checks: scene state, player, camera (tests/e2e)
// ?debug=1 — AR state on the phone screen (there is no console there)
const debugBox = new URLSearchParams(location.search).has('debug') ? Object.assign(document.createElement('pre'), { id: 'debug' }) : null
if (debugBox) document.body.append(debugBox)
const debugInfo: Record<string, unknown> = {}
function showDebug(info: Record<string, unknown>) {
  if (!debugBox) return
  Object.assign(debugInfo, info)
  debugBox.textContent = Object.entries(debugInfo).map(([k, v]) => `${k}: ${v}`).join('\n')
}
// The phone sends a short snapshot by itself: errors, video, shaders (friends' iPhones: all we can see is this)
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
    video: v ? `rs=${v.readyState} ${v.videoWidth}×${v.videoHeight} t=${v.currentTime.toFixed(2)} ${v.paused ? 'paused' : 'playing'}${v.error ? ` error ${v.error.code}` : ''}` : '—',
    audio: player?.audio ? player.audio.ctx.state : '—',
    frames: hooks.frames ?? 0,
    play: hooks.playError ?? 'ok',
    shader: hooks.shaderError ?? 'ok',
    gl: gl ? `${gl.getParameter(gl.VERSION)} | ${dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '?'}` : '—',
    screen: `${innerWidth}×${innerHeight}@${devicePixelRatio}`,
  }
}

// No console on the phone: every half second — what is going on with video, sound and the scene (?debug=1)
if (debugBox) setInterval(() => showDebug(snapshot()), 500)
const hooks: Record<string, unknown> = {}
;(window as any).__holo = hooks
// Checking AR capture without real WebXR (tests/e2e/ar-capture.e2e.ts)
hooks.ArCapture = ArCapture

/** Splash status line: shown only while loading or when something went wrong — a loaded message needs no status */
function splash(key: I18nKey, opts: { reply?: boolean; progress?: number; vars?: Record<string, string | number> } = {}) {
  setText($('splash-status'), key, opts.vars)
  $('splash-status').hidden = false
  $('splash-reply').hidden = !opts.reply
  if (opts.progress !== undefined) $('splash-progress').style.width = `${Math.round(opts.progress * 100)}%`
}

// ---------- coach marks: one short line at a time, they queue up ----------
const coachQueue: { key: I18nKey; ms: number; vars?: Record<string, string | number> }[] = []
let coachTimer = 0
function coach(key: I18nKey, ms = 3500, vars?: Record<string, string | number>) {
  coachQueue.push({ key, ms, vars })
  if (!coachTimer) nextCoach()
}
function nextCoach() {
  const c = coachQueue.shift()
  const el = $('coach')
  if (!c) { el.hidden = true; coachTimer = 0; return }
  setText(el, c.key, c.vars)
  el.hidden = false
  coachTimer = window.setTimeout(nextCoach, c.ms)
}
function clearCoach() { coachQueue.length = 0; clearTimeout(coachTimer); coachTimer = 0; $('coach').hidden = true }

// ---------- 1. Manifest and bundle, while the person reads the splash ----------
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
  if (!res.ok || !res.body) throw new Error(`atlas: ${res.status}`)
  const len = Number(res.headers.get('content-length')) || total
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let got = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    got += value.length
    const p = 0.5 + 0.5 * Math.min(1, got / len)
    $('splash-progress').style.width = `${Math.round(p * 100)}%`
    // the button itself shows how much is left: the person looks at it, not at a thin bar
    setText($('btn-view'), 'view.loadingBtn', { p: Math.round(p * 100) })
  }
  return URL.createObjectURL(new Blob(chunks as BlobPart[], { type: 'video/mp4' }))
}

/** The link card (the sender's glowing silhouette) as the splash picture; once and errors keep the projector disc */
function showHero() {
  void fetch(api('card.png')).then((r) => (r.ok ? r.blob() : Promise.reject())).then((b) => {
    const img = $<HTMLImageElement>('hero-img')
    img.onload = () => { img.hidden = false }
    img.src = URL.createObjectURL(b)
  }).catch(() => {})
}

// ---------- 2. Scene and controls ----------
let player: Player
let renderer: THREE.WebGLRenderer
let ar: ArHandle | null = null
let cameraMode: CameraModeHandle | null = null
let recorder: DemoRecorder | null = null
let recTimer = 0
/** AR closed unexpectedly or the camera was refused: the next "View" goes straight to 3D */
let force3d = false
let userExit = false
let canAr = false
let replyHref = '/?reply=1'

function openSheet(id: 'end-card' | 'rec-sheet' | null) {
  for (const s of ['end-card', 'rec-sheet'] as const) $(s).hidden = s !== id
  $('overlay').classList.toggle('sheet-open', id !== null)
  if (id) closeMore()
}

// "⋯" pauses the message: a 6-second clip would otherwise end while the person reads the menu, and the end sheet
// would replace it. Closing the menu by hand (⋯ again, Escape, a tap on the scene) continues where it was.
let menuResume = false
/** the message ended while the menu was open (a late "ended" right at the pause): the end sheet waits for the menu */
let endPending = false
function openMore() {
  menuResume = !!player?.playing
  if (menuResume) player.pause()
  $('more-sheet').hidden = false
  $('btn-more').setAttribute('aria-expanded', 'true')
}
/** resume — closed by the person, not by an action in the menu: playback continues (or the waiting end sheet shows) */
function closeMore(resume = false) {
  if ($('more-sheet').hidden) return
  $('more-sheet').hidden = true
  $('btn-more').setAttribute('aria-expanded', 'false')
  const wasPlaying = menuResume
  menuResume = false
  const ended = endPending
  endPending = false
  if (!resume) return
  if (ended) openSheet('end-card')
  else if (wasPlaying) void player.play().catch(() => {})
}

function bindPanel() {
  const v = player.video
  const btnPlay = $<HTMLButtonElement>('btn-play')
  const seek = $<HTMLInputElement>('seek')
  let dragging = false
  btnPlay.onclick = () => void Promise.resolve(player.toggle()).catch((e) => { hooks.playError = `${e?.name}: ${e?.message}`; report('play', { msg: hooks.playError }) })
  seek.oninput = () => { dragging = true; player.seek(Number(seek.value) * player.duration) }
  seek.onchange = () => { dragging = false }
  const sync = () => {
    btnPlay.innerHTML = player.playing ? ICON.pause : ICON.play
    setAria(btnPlay, player.playing ? 'panel.pause' : 'panel.play')
    $('time').textContent = fmt(player.playing || v.currentTime > 0 ? v.currentTime : player.duration)
    if (!dragging) seek.value = String(v.currentTime / player.duration)
    // an error (no WebGL) is a final state: a late pause event from stopping the video does not override it
    const st = document.body.dataset.state
    if (st !== 'error' && st !== 'ar-searching' && st !== 'splash') setState(player.playing ? 'playing' : v.ended ? 'ended' : 'paused')
  }
  for (const ev of ['play', 'pause', 'timeupdate', 'seeked', 'ended']) v.addEventListener(ev, sync)
  v.addEventListener('error', () => { hooks.videoError = v.error?.code ?? -1; showDebug({ video: `error ${v.error?.code}: ${v.error?.message ?? ''}` }); report('video', { code: v.error?.code, msg: v.error?.message }) })
  // the end: a sheet with the reply (docs/06); the hologram stays visible above it
  v.addEventListener('ended', () => {
    // while recording a screen video — loop and no sheet: the clip is shorter than the video being recorded
    if (recorder?.active) { player.seek(0); void player.play().catch(() => {}); return }
    if (!$('more-sheet').hidden) { endPending = true; return } // not over the menu the person is reading
    openSheet('end-card')
  })
  v.addEventListener('play', () => { if (!$('end-card').hidden) openSheet(null); $('big-play').hidden = true })
  v.addEventListener('playing', () => loading(false))
  $('btn-replay').onclick = () => { openSheet(null); player.seek(0); void player.play().catch(() => {}) }
  $('btn-replace').onclick = () => { closeMore(); ar?.replace() }
  $('btn-rec').onclick = () => void toggleRecording()
  $('rec-stop').onclick = () => void toggleRecording()

  // sound: a mute toggle (the hologram talks; in a public place one wants it quiet)
  const mute = $<HTMLButtonElement>('btn-mute')
  const syncMute = () => {
    mute.innerHTML = player.muted ? ICON.muted : ICON.sound
    mute.setAttribute('aria-pressed', String(player.muted))
    setAria(mute, player.muted ? 'panel.unmute' : 'panel.mute')
  }
  mute.onclick = () => { player.setMuted(!player.muted); syncMute() }
  onLang(syncMute)
  syncMute()

  // "⋯": a screen video, the room (camera), the size, "move" in AR
  $('btn-more').onclick = () => { if ($('more-sheet').hidden) openMore(); else closeMore(true) }
  bindFit()
  // space — play/pause, arrows — 5 s back/forward (on a computer; on a button or in a field the key does its own thing)
  addEventListener('keydown', (e) => {
    if ($('overlay').hidden || e.repeat) return
    if ((e.target as HTMLElement).closest?.('button, a, input, select, textarea')) return
    if (e.code === 'Space') { e.preventDefault(); void Promise.resolve(player.toggle()).catch(() => {}) }
    else if (e.code === 'ArrowLeft') player.step(-1)
    else if (e.code === 'ArrowRight') player.step(1)
    else if (e.code === 'Escape') closeMore(true)
  })
  // the lift chosen by the sender; the recipient can adjust it under "Size"
  applyFit({ lift: player.manifest.geometry.lift_m ?? 0 })
  $('btn-camera').onclick = () => { closeMore(); void toggleCamera() }
  $('rec-close').onclick = () => openSheet(null)
  $('btn-exit').onclick = () => { userExit = true; if (ar) ar.end(); else exitFallback() }
  $('big-play').onclick = () => { $('big-play').hidden = true; void player.begin().catch(() => { $('big-play').hidden = false }) }
  bindTapToPlay()
  sync()
}

/** A tap on the hologram (not a drag) — play/pause, as everywhere with video */
function bindTapToPlay() {
  const canvas = $<HTMLCanvasElement>('stage')
  let down: { x: number; y: number; t: number } | null = null
  canvas.addEventListener('pointerdown', (e) => {
    // with the menu open, a tap on the scene only closes it (and playback continues) — it is not also a play/pause tap
    if (!$('more-sheet').hidden) { down = null; closeMore(true); return }
    down = { x: e.clientX, y: e.clientY, t: performance.now() }
  })
  canvas.addEventListener('pointerup', (e) => {
    if (!down || ar) return
    const tap = Math.hypot(e.clientX - down.x, e.clientY - down.y) < 10 && performance.now() - down.t < 350
    down = null
    if (!tap) return
    // over the end sheet a tap brings the panel back (scrub, screen video); otherwise — play/pause
    if (!$('end-card').hidden) openSheet(null)
    else void Promise.resolve(player.toggle()).catch(() => {})
  })
}

let fallback: { scene: THREE.Scene; camera: THREE.PerspectiveCamera; controls: OrbitControls; resize: () => void } | undefined
// ?probe=1 — check the contact glitch without a phone: a ball moves through the hologram like a hand in AR
let probe: { p: ContactProbe; auto: boolean } | undefined

/** Height of the panel area at the bottom: the scene is framed above it, so the projector is not hidden behind the controls */
function panelHeight(): number {
  const p = $('panel')
  if ($('overlay').hidden || p.offsetParent === null) return 0
  return innerHeight - p.getBoundingClientRect().top
}

function startFallback() {
  // Fallback: the same message in plain 3D, orbit with a finger. No apologies or explanations (docs/06).
  const canvas = $<HTMLCanvasElement>('stage')
  canvas.hidden = false
  if (fallback) { runFallback(); return }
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
  controls.target.set(0, h * 0.5, 0)
  controls.enableDamping = true
  controls.minDistance = 0.25
  controls.maxDistance = 6
  controls.maxPolarAngle = Math.PI * 0.495
  controls.update()
  // the first seconds: a slow turn hints that it can be spun; the first touch stops it for good
  controls.autoRotateSpeed = 1.2
  controls.addEventListener('start', () => { controls.autoRotate = false; hooks.dragged = true })
  const resize = () => {
    if (cameraMode) return
    renderer.setSize(innerWidth, innerHeight, false)
    // frame above the panel: a virtual taller picture, of which the visible part is the top
    const p = Math.round(panelHeight() * 0.6)
    camera.aspect = innerWidth / (innerHeight + p)
    camera.setViewOffset(innerWidth, innerHeight + p, 0, p, innerWidth, innerHeight)
    camera.updateProjectionMatrix()
  }
  addEventListener('resize', resize)
  new ResizeObserver(resize).observe($('panel'))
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
  runFallback()
}

function runFallback() {
  const { scene, camera, controls, resize } = fallback!
  scene.add(player.holo.root)
  controls.enabled = true
  resize()
  Object.assign(hooks, { scene, camera, controls, mode: 'fallback' })
  player.holo.startIntro(performance.now() / 1000) // the effect's stage is drawn, the figure appears
  if (!hooks.dragged) {
    controls.autoRotate = true
    setTimeout(() => { controls.autoRotate = false }, 3500)
  }
  renderer.setAnimationLoop(() => {
    controls.update()
    camera.updateMatrixWorld()
    player.frame(performance.now() / 1000, camera)
    if (probe) {
      if (probe.auto) {
        const s = performance.now() / 1000, h = player.manifest.geometry.world_height_m
        // enters and leaves the hologram: contact shows where the ball crosses its surface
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
  setText($('btn-camera-label'), 'panel.room')
}

// ---------- scale and lift above the projector ----------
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

  // Gestures (the layer turns on in AR after placement): two fingers — pinch, one — up/down
  const layer = $('gestures')
  const pts = new Map<number, { x: number; y: number }>()
  let start: { dist: number; scale: number; y: number; lift: number } | null = null
  const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y) }
  const midY = () => [...pts.values()].reduce((s, p) => s + p.y, 0) / pts.size
  const restart = () => { start = pts.size ? { dist: pts.size > 1 ? dist() : 0, scale: player.holo.fit.scale, y: midY(), lift: player.holo.fit.lift } : null }
  layer.addEventListener('pointerdown', (e) => { layer.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); restart(); closeMore(true) })
  layer.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId) || !start) return
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
    // up the screen — higher above the projector; half a screen ≈ 0.5 m
    const lift = start.lift + ((start.y - midY()) / innerHeight) * 1.0
    if (pts.size > 1 && start.dist > 0) applyFit({ scale: start.scale * (dist() / start.dist), lift })
    else applyFit({ lift })
  })
  const up = (e: PointerEvent) => { pts.delete(e.pointerId); restart() }
  layer.addEventListener('pointerup', up)
  layer.addEventListener('pointercancel', up)
}

// ---------- "In your room" (camera as background, gyroscope) ----------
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
      // a new scene — from the beginning: the stage appears, the message starts over
      player.holo.startIntro(performance.now() / 1000)
      player.seek(0)
      void player.play().catch(() => {})
      setText($('btn-camera-label'), 'panel.back3d')
      coach('panel.cameraTip', 4500)
    } catch (e) {
      startFallback()
      if ((e as Error).name === 'NotAllowedError') showSheet('demo.cameraFailed', 'demo.cameraAllow')
      else showSheet('demo.cameraFailed', { raw: (e as Error).message })
    }
  } finally {
    btn.disabled = false
  }
}

// ---------- screen video ----------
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
  openSheet('rec-sheet')
}

/** The app in the stores (the server adds <meta name="holo-app">): store buttons, on Android also "Open in the app" */
function showAppPromo() {
  const raw = document.querySelector<HTMLMetaElement>('meta[name="holo-app"]')?.content
  if (!raw) return
  let app: { ios?: string; android?: string; androidPackage?: string }
  try { app = JSON.parse(raw) } catch { return }
  const ua = navigator.userAgent
  const ios = /iPhone|iPad|iPod/.test(ua), android = /Android/.test(ua)
  const set = (id: string, href?: string) => { if (href && /^https:\/\//.test(href)) { $<HTMLAnchorElement>(id).href = href; $(id).hidden = false } }
  // own platform — its store; on a computer — both
  if (!android) set('app-ios', app.ios)
  if (!ios) set('app-android', app.android)
  // Android: the page is already open in the browser and will not switch to the app by itself; an intent opens the app, or the store if it is missing
  if (android && app.androidPackage && /^[\w.]+$/.test(app.androidPackage)) {
    const fallbackUrl = encodeURIComponent(app.android || location.href)
    $<HTMLAnchorElement>('app-open').href = `intent://${location.host}${location.pathname}#Intent;scheme=https;package=${app.androidPackage};S.browser_fallback_url=${fallbackUrl};end`
    $('app-open').hidden = false
  }
  $('app-promo').hidden = $('app-ios').hidden && $('app-android').hidden && $('app-open').hidden
}

function publicHost(): string {
  const base = document.querySelector<HTMLMetaElement>('meta[name="holo-public"]')?.content
  let host = location.host
  try { if (base) host = new URL(base).host } catch { /* broken address — keep the current one */ }
  hooks.watermarkUrl = host
  return host
}

async function toggleRecording() {
  const btn = $<HTMLButtonElement>('btn-rec')
  const label = $('btn-rec-label')
  if (recorder?.active) {
    clearInterval(recTimer)
    btn.disabled = true
    if (ar?.capture) ar.capture.active = false
    const result = await recorder.stop()
    recorder = null
    btn.disabled = false
    btn.setAttribute('aria-pressed', 'false')
    setText(label, 'panel.screenVideo')
    $('rec-stop').hidden = true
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
  openSheet(null)
  closeMore()
  // caption in the corner of the clip: people on social networks find the service by it — the public address (as in links), not the home one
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
  // a video of a still hologram is no video: the recording starts the message from the beginning
  player.seek(0)
  void player.play().catch(() => {})
  const t0 = performance.now()
  $('rec-stop').hidden = false
  const tick = () => { const s = `■ ${fmt((performance.now() - t0) / 1000)}`; setRaw(label, s); setRaw($('rec-stop'), s) }
  tick()
  recTimer = window.setInterval(tick, 500)
}

function showSplashAgain(reason?: 'ar-ended') {
  clearCoach()
  loading(false)
  closeMore()
  openSheet(null)
  $('stage').hidden = true
  $('overlay').hidden = true
  $('ar-hint').hidden = true
  $('big-play').hidden = true
  $('screen-splash').hidden = false
  // after leaving — a visible path to replying (docs/06, return loop)
  $('splash-reply').hidden = inApp
  setText($('splash-reply'), 'view.reply')
  if (reason === 'ar-ended') {
    // the system closed AR (tracking lost, another app): say so and offer the 3D view in one tap
    force3d = true
    splash('view.arEnded', { reply: !inApp })
  }
  setViewLabel(force3d || !canAr ? 'view.view' : 'view.viewAr')
  $('ar-privacy').hidden = force3d || !canAr
  setState('splash')
}

/** "View" and the poster (also a button) say the same — for a screen reader too */
function setViewLabel(key: I18nKey) {
  setText($('btn-view'), key)
  setAria($('hero'), key)
}
/** the loading cue between "View" and the first played frame */
function loading(on: boolean) { $('stage-loading').hidden = !on }

function exitFallback() {
  if (recorder?.active) void toggleRecording()
  cameraMode?.stop()
  cameraMode = null
  player.pause()
  renderer.setAnimationLoop(null)
  showSplashAgain()
}

/** Wait until the scene has drawn a frame (the picture is on screen) */
function firstFrame(): Promise<void> {
  const f0 = (hooks.frames as number) ?? 0
  return new Promise((done) => {
    const check = () => (((hooks.frames as number) ?? 0) > f0 ? done() : requestAnimationFrame(check))
    check()
  })
}

/** Start watching from the beginning with sound; refused (no gesture inside the app) — a big ▶ */
async function beginPlayback(started: Promise<boolean>) {
  if (!(await started)) { loading(false); $('big-play').hidden = false; return }
  try {
    await player.begin()
  } catch (e) {
    hooks.playError = `${(e as Error)?.name}: ${(e as Error)?.message}`
    loading(false)
    $('big-play').hidden = false
    return
  }
  loading(false)
  // iPhone: Web Audio follows the silent switch — the person may hear nothing and never learn there was a voice
  if (isIos && !hooks.iosHinted) { hooks.iosHinted = true; coach('view.iosSound', 4000) }
  if (hooks.mode === 'fallback' && !hooks.dragged) coach('view.dragHint', 3000)
}

let searchTimer = 0
/** Resolves when the start of playback after "View" has settled (checks freeze a frame only after it) */
let playbackSettled: Promise<void> = Promise.resolve()
async function view() {
  let settle!: () => void
  playbackSettled = new Promise((r) => { settle = r })
  try { await viewInner() } finally { settle() }
}
async function viewInner() {
  hooks.viewClickedAt = performance.now()
  userExit = false
  // before the first await — while the tap is still "live" for iOS: sound unlocks only here
  const started = player.start().then(() => true, (e) => { hooks.playError = `${e?.name}: ${e?.message}`; return false })
  $('screen-splash').hidden = true
  $('overlay').hidden = false
  openSheet(null)
  loading(true)
  setState(player.playing ? 'playing' : 'paused') // the splash is over: from here the video events drive the state
  if (!renderer) {
    try {
      renderer = new THREE.WebGLRenderer({ canvas: $<HTMLCanvasElement>('stage'), antialias: true, alpha: true })
    } catch (e) {
      // the browser disabled 3D (GPU process crash, old driver): otherwise — sound without a picture and not a word why
      report('webgl', { msg: String((e as Error)?.message).slice(0, 200) })
      player.pause()
      loading(false)
      $('overlay').hidden = true
      $('screen-splash').hidden = false
      $('btn-view').hidden = true // pressing again will not change anything
      $<HTMLButtonElement>('hero').disabled = true
      $('ar-privacy').hidden = true
      splash('view.noWebgl', { reply: true })
      setState('error')
      return
    }
    // the shader did not compile (iPhone: a different compiler) — no hologram but the rest of the scene is there; there is no other way to find out
    renderer.debug.onShaderError = (gl, program, vs, fs) => {
      const log = [gl.getProgramInfoLog(program), gl.getShaderInfoLog(vs), gl.getShaderInfoLog(fs)].filter(Boolean).join(' | ').slice(0, 1500)
      hooks.shaderError = log || 'unknown'
      console.error('[holo] shader:', log)
      report('shader', { log })
    }
    setTimeout(() => report('snapshot', snapshot()), 6000)
  }
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  hooks.renderer = renderer
  let denied = false
  if (!force3d && canAr) {
    const hint = (key: I18nKey) => { setText($('ar-hint'), key); $('ar-hint').hidden = false }
    ar = await startAr(renderer, player, $('overlay'), {
      onEnd: () => {
        clearTimeout(searchTimer)
        if (recorder?.active) void toggleRecording()
        ar = null
        $('gestures').hidden = true
        showSplashAgain(userExit ? undefined : 'ar-ended')
      },
      onSearching: () => {
        // coaching: first "move the phone slowly" (ARCore needs motion to find a surface); a surface — "tap here";
        // nothing for 10 s — "just tap": the hologram appears in front of you anyway
        player.pause()
        loading(false) // AR has its own hint while searching
        hint('view.arSearch')
        clearTimeout(searchTimer)
        searchTimer = window.setTimeout(() => { if (document.body.dataset.state === 'ar-searching') hint('view.arAnywhere') }, 10000)
        $('gestures').hidden = true
        closeMore()
        setState('ar-searching')
      },
      onSurface: (found) => { if (document.body.dataset.state === 'ar-searching') hint(found ? 'view.arTap' : 'view.arSearch') },
      onPlaced: () => {
        clearTimeout(searchTimer)
        player.holo.startIntro(performance.now() / 1000)
        $('ar-hint').hidden = true
        $('gestures').hidden = false
        setState('paused')
        // the tap that placed it is a gesture: start right away, with sound
        void beginPlayback(started)
        coach('view.arGestures', 4000)
      },
      onFirstFrame: () => { hooks.firstFrameAt = performance.now() },
      onFail: (reason) => { denied = reason === 'denied' },
      onDebug: debugBox ? showDebug : undefined,
    })
    if (ar) {
      hooks.mode = 'ar'
      $('btn-replace').hidden = false
      $('btn-camera').hidden = true
      return
    }
    // refused or failed — 3D, and from now on without asking again
    force3d = true
  }
  startFallback()
  if (denied) coach('view.noCamera3d', 3500)
  await firstFrame()
  await beginPlayback(started)
}

async function main() {
  setState('loading')
  // AR on this device? The button and the camera notice depend on it (asked while the bundle downloads)
  const arCheck = arSupported().then((ok) => { canAr = ok })
  const manifest = await loadManifest()
  if (!manifest) return
  hooks.manifest = manifest
  splash('view.loadingMsg', { progress: 0.5 })
  showHero()
  const dur = $('hero-dur')
  dur.textContent = fmt(Math.round(manifest.duration_ms / 1000))
  dur.hidden = false
  $('splash-what').hidden = false
  $('splash-chips').hidden = false
  // the reply knows whom it is for: the studio shows it and the share text is about a reply (sender: /?reply=1&to=…)
  if (manifest.sender_name) replyHref = `/?reply=1&to=${encodeURIComponent(manifest.sender_name)}`
  for (const id of ['btn-reply', 'btn-reply-end', 'splash-reply']) $<HTMLAnchorElement>(id).href = replyHref
  let src: string
  try {
    src = await prefetchAtlas(manifest.atlas.url, 5e6)
  } catch {
    splash('view.loadFailed', { reply: true })
    setState('error')
    setText($('btn-view'), 'view.view')
    return
  }
  player = new Player(manifest, src)
  hooks.player = player
  // Matching the studio preview (S4): the same frame, the same shader, the same framing
  hooks.still = async (t: number) => {
    await playbackSettled // autoplay rewinds to the start once the scene shows — freeze the frame after that, not before
    await videoAt(player.video, t)
    return toBase64(renderStill(renderer, player.holo.material, manifest.geometry.world_height_m, t))
  }
  bindPanel()
  // loaded: the status and the bar have done their job
  $('splash-status').hidden = true
  $('splash-bar').hidden = true
  showAppPromo()
  $('splash-once').hidden = !manifest.once
  // "Anna sends you a hologram" — if the sender gave a name; as text, not markup
  if (manifest.sender_name) {
    const name = manifest.sender_name
    setText($('splash-title'), 'view.from', { name })
    setRaw($('from-name'), name)
    $('from-name').hidden = false
    setText($('end-who'), 'view.replyWho', { name })
    $('end-who').hidden = false
    // and in the tab title — after the page is translated (onLang is also called on language change)
    onLang(() => { document.title = tr('view.from', { name }) })
  }
  await arCheck
  const btn = $<HTMLButtonElement>('btn-view')
  setViewLabel(canAr ? 'view.viewAr' : 'view.view')
  $('ar-privacy').hidden = !canAr
  btn.disabled = false
  btn.onclick = () => void view()
  // the poster's ▶ is what people tap first: it starts the message just like "View"
  const hero = $<HTMLButtonElement>('hero')
  hero.disabled = false
  hero.onclick = () => { if (!btn.disabled && !btn.hidden) void view() }
  setState('splash')
  // inside the app the person already chose this message: straight into watching, no splash
  if (inApp) void view()
}

void main()
