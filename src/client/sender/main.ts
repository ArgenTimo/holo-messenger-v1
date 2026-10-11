import { inApp, toApp } from '../net' // first: the ngrok header on every request
import { CircleRecorder, MIN_S, MAX_S, openCamera, NoAudioError, type Recording } from './recorder'
import { DEFAULT_EFFECT, NEUTRAL_KNOBS, applyKnobs, isEffectId, type EffectId, type StudioKnobs } from '../../shared/effects'
import { setupStudio, type Studio } from './studio'
import { scanlineProbe } from '../scene/scanline-probe'
import * as voiceFx from '../audio/voice-fx'
import { VolumePreview } from '../scene/volume-preview'
import { parseManifest, SHAPES, DEFAULT_SHAPE_VIEW, DEPTH_AMOUNT_RANGE, DEFAULT_DEPTH_AMOUNT, DEPTH_SCALE_MAX, isShape, type Manifest, type Shape, type ShapeView } from '../../shared/manifest'
import { clampShapeView } from '../../shared/shape-view'
import { QUALITIES, QUALITY, isQuality, type Quality } from '../../shared/quality'
import { SUBJECTS, DEFAULT_SUBJECT, isSubject, type Subject } from '../../shared/subject'
import { t, num, lang, setText, setAria, setRaw, applyDom, onLang, type I18nKey } from '../i18n'
import { initTheme, mountPrefs } from '../ui/prefs'
import { MIN_DURATION_S, MAX_DURATION_S } from '../../shared/limits'

initTheme()
applyDom()
mountPrefs(document.getElementById('prefs')!)

/** Why the server refused — in the person's language: by code, otherwise as the server sent it */
/** fetch without a network throws TypeError ("Failed to fetch", "Load failed" in Safari) — not what a person needs to see */
const isNetworkError = (e: unknown) => e instanceof TypeError || !navigator.onLine

function reasonText(body: { reason_code?: string; reason?: string; code?: string; errors?: string[]; error?: string; retry_after_s?: number }, status?: number): string {
  const code = body.reason_code ?? body.code
  if (code === 'rate_limited') return t('reason.rate_limited', { min: Math.max(1, Math.ceil((body.retry_after_s ?? 60) / 60)) })
  if (code === 'duration') return t('reason.duration', { min: MIN_DURATION_S, max: MAX_DURATION_S })
  if (code && Object.hasOwn(REASONS, `reason.${code}`)) return t(`reason.${code}` as I18nKey)
  return body.reason ?? body.errors?.join('; ') ?? body.error ?? t('reason.http', { status: status ?? '?' })
}
const REASONS: Record<string, true> = Object.fromEntries(['no_audio', 'not_video', 'unsupported', 'too_large', 'duration', 'failed', 'interrupted', 'source_lost', 'cancelled', 'rate_limited', 'busy', 'ultra_busy', 'locked'].map((c) => [`reason.${c}`, true]))

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

// The studio remembers choices between visits (on this device): effect, shape, link lifetime, quality.
// Mode is not remembered — "volumetric" would start GPU recomputation for every new recording; same for "Ultra" (up to half an hour).
const STUDIO_PREFS = 'holo.studio'
const saved: { effect?: string; shape?: string; lifetime?: string; quality?: string; subject?: string; depth?: number } = (() => {
  try { return JSON.parse(localStorage.getItem(STUDIO_PREFS) ?? '{}') ?? {} } catch { return {} }
})()
const remember = (patch: typeof saved) => {
  Object.assign(saved, patch)
  try { localStorage.setItem(STUDIO_PREFS, JSON.stringify(saved)) } catch { /* private mode — not remembered */ }
}
const LIFETIMES = ['days_7', 'days_30', 'once']

const state = {
  facing: 'user' as 'user' | 'environment',
  stream: undefined as MediaStream | undefined,
  recording: undefined as Recording | undefined,
  mode: 'flat' as 'flat' | 'volumetric',
  effectId: (isEffectId(saved.effect) ? saved.effect : DEFAULT_EFFECT) as EffectId,
  knobs: { ...NEUTRAL_KNOBS } as StudioKnobs,
  shape: 'silhouette' as Shape,
  shapeView: { ...DEFAULT_SHAPE_VIEW } as ShapeView,
  /** framing: 0 — full frame (default), 1 — fill */
  frameZoom: 0,
  /** Server drafts for the current recording — per mode. The finished draft is what gets sent */
  /** key — mode, plus quality for volumetric: every recomputation is remembered */
  drafts: {} as Record<string, Draft>,
  quality: (isQuality(saved.quality) && !QUALITY[saved.quality].ultra ? saved.quality : 'standard') as Quality,
  /** "how 3D" — relief multiplier (DEPTH_AMOUNT_RANGE); remembered: it is a matter of taste */
  depthAmount: typeof saved.depth === 'number' && saved.depth >= DEPTH_AMOUNT_RANGE[0] && saved.depth <= DEPTH_AMOUNT_RANGE[1] ? saved.depth : DEFAULT_DEPTH_AMOUNT,
  /** what to cut out (shared/subject.ts): remembered — "head" for calibration, "object" for products */
  subject: (isSubject(saved.subject) ? saved.subject : DEFAULT_SUBJECT) as Subject,
}
type Mode = 'flat' | 'volumetric'
interface Draft { mode: Mode; quality: Quality; blob: Blob; id?: string; status: 'uploading' | 'processing' | 'ready' | 'failed'; reason?: string; atlasUrl?: string; manifest?: Manifest }
let studio: Studio | undefined
// Real segmentation on the server → the flat result is a silhouette, not a circle. The preview then comes from the server too.
const health = fetch('/api/v1/health').then((r) => r.json()).catch(() => ({})) as Promise<{ segmentation?: string; gpu?: boolean | string; qualities?: Quality[] }>
const serverSegments = health.then((h) => !!h.segmentation && h.segmentation !== 'box')
const draftKey = (mode: Mode, quality: Quality = state.quality, zoom = state.frameZoom, subject = state.subject) => `${mode === 'volumetric' ? `volumetric:${quality}` : 'flat'}:${zoom}:${subject}`
let volume: VolumePreview | undefined
const currentEffect = () => ({ id: state.effectId, params: applyKnobs(state.effectId, state.knobs) })

function show(id: 'record' | 'studio' | 'sent') {
  for (const s of document.querySelectorAll<HTMLElement>('.screen')) s.hidden = s.id !== `screen-${id}`
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

// ---------------- recording ----------------
const live = $<HTMLVideoElement>('live')
const recorded = $<HTMLVideoElement>('recorded')
const circle = $('circle')
const ring = $('ring-progress')
const btnRecord = $<HTMLButtonElement>('btn-record')
const recordError = $('record-error')

const minLeft = $('min-left')
const timerText = $('timer-text')
const recorder = new CircleRecorder(
  (s) => {
    timerText.textContent = fmt(s)
    ring.style.strokeDashoffset = String(1 - Math.min(1, s / MAX_S))
    // the minimum is visible while recording: "3 s more", then "you can stop now"; Stop works only from the minimum —
    // a "too short" error after the fact is a lost take, not feedback
    if (s < MIN_S) setText(minLeft, 'rec.minLeft', { n: Math.ceil(MIN_S - s) }); else setText(minLeft, 'rec.canStop')
    btnRecord.disabled = s < MIN_S
  },
  () => void stopRecording(),
)

// The minimum length as a tick on the ring (the ring starts at the top and runs clockwise up to MAX_S)
{
  const a = (MIN_S / MAX_S) * 2 * Math.PI
  const tick = $('ring-min')
  // the svg is rotated by -90°, so angle 0 is at 3 o'clock of the unrotated drawing
  const at = (r: number) => [50 + r * Math.cos(a), 50 + r * Math.sin(a)]
  const [x1, y1] = at(43), [x2, y2] = at(50)
  tick.setAttribute('x1', String(x1)); tick.setAttribute('y1', String(y1)); tick.setAttribute('x2', String(x2)); tick.setAttribute('y2', String(y2))
}

// The camera is its own step (S2): the person sees themselves before the first take, and the permission prompt is not
// mixed with "record". If access was granted before, the camera turns on by itself and "Record" records at once.
let cameraOn = false
let permissionGranted = false
const errorBox = $('record-error-box')
/** One way forward at a time: while a camera error is shown, its "Try again" is the action — the main button hides */
function clearRecordError() { setRaw(recordError, ''); errorBox.hidden = true; $('record-controls').hidden = !!state.recording }
function syncRecordButton() {
  setText(btnRecord, recorder.recording ? 'rec.stop' : cameraOn || permissionGranted ? 'rec.record' : 'rec.enableCamera')
  btnRecord.classList.toggle('stop', recorder.recording) // recording looks like recording: red Stop, a pulsing REC dot
  if (!recorder.recording) btnRecord.disabled = false
  $('camera-off').hidden = cameraOn
  $('btn-flip').hidden = !cameraOn
  circle.classList.toggle('camera-on', cameraOn)
  $('timer').classList.toggle('off', !cameraOn) // "0:00" before there is anything to time means nothing
}
function showCameraError(e: unknown) {
  const name = (e as Error)?.name
  if (e instanceof NoAudioError) setText(recordError, 'rec.noMic')
  else if (name === 'NotAllowedError' || name === 'SecurityError') setText(recordError, 'rec.noAccess')
  else setText(recordError, 'rec.cameraFailed', { msg: (e as Error).message })
  // "how to allow" only when the browser said no — other failures are not about permissions
  $('howto').hidden = !(name === 'NotAllowedError' || name === 'SecurityError' || e instanceof NoAudioError)
  $('btn-retry').hidden = false // the too-short note shares this box but has no retry of its own
  errorBox.hidden = false
  $('record-controls').hidden = true
}

async function ensureCamera() {
  if (state.stream) return state.stream
  state.stream = await openCamera(state.facing)
  live.srcObject = state.stream
  live.classList.toggle('mirror', state.facing === 'user')
  return state.stream
}

async function enableCamera(): Promise<boolean> {
  clearRecordError()
  try {
    await ensureCamera()
  } catch (e) {
    showCameraError(e)
    state.stream?.getTracks().forEach((t) => t.stop())
    state.stream = undefined
    cameraOn = false
    syncRecordButton()
    return false
  }
  cameraOn = true
  permissionGranted = true
  syncRecordButton()
  return true
}

async function startRecording() {
  clearRecordError()
  // first tap without granted access: only turn the camera on — the person frames themselves, then records
  if (!cameraOn && !permissionGranted) { await enableCamera(); return }
  if (!cameraOn && !(await enableCamera())) return
  try {
    recorder.start(state.stream!)
  } catch (e) {
    showCameraError(e)
    return
  }
  circle.classList.add('recording')
  setText(minLeft, 'rec.minLeft', { n: MIN_S })
  syncRecordButton()
  btnRecord.disabled = true // until the minimum length (the tick on the ring)
  navigator.vibrate?.(30) // feedback: recording started
  $<HTMLButtonElement>('btn-flip').disabled = true
  document.body.dataset.state = 'recording'
}

async function stopRecording() {
  if (!recorder.recording) return
  const rec = await recorder.stop()
  circle.classList.remove('recording')
  setRaw(minLeft, '')
  syncRecordButton()
  navigator.vibrate?.([20, 40, 20])
  $<HTMLButtonElement>('btn-flip').disabled = false
  if (rec.seconds < MIN_S) {
    // only by an interrupted recording (Stop is off before the minimum): the main button records again, no second action
    setText(recordError, 'rec.tooShort', { n: MIN_S })
    $('howto').hidden = true
    $('btn-retry').hidden = true
    errorBox.hidden = false
    document.body.dataset.state = 'ready'
    return
  }
  state.recording = rec
  recorded.src = URL.createObjectURL(rec.blob)
  recorded.classList.toggle('mirror', state.facing === 'user')
  recorded.hidden = false
  live.hidden = true
  void recorded.play().catch(() => {})
  $('record-controls').hidden = true
  $('recorded-controls').hidden = false
  setText($('record-hint'), 'rec.recorded', { time: fmt(rec.seconds) })
  document.body.dataset.state = 'recorded'
}

btnRecord.onclick = () => (recorder.recording ? stopRecording() : startRecording())
$('camera-off').onclick = () => void enableCamera()
$('btn-retry').onclick = () => void enableCamera()
syncRecordButton()
// access granted before (a returning person): the camera is on right away — no black circle
void navigator.permissions?.query({ name: 'camera' as PermissionName }).then((p) => {
  if (p.state !== 'granted') return
  permissionGranted = true
  syncRecordButton()
  if (!state.recording && document.body.dataset.state === 'ready') void enableCamera()
}).catch(() => {})
// Space on a computer — record/stop while on the recording screen (on a button or input Space does its own thing)
addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.repeat || $('screen-record').hidden) return
  if (!['ready', 'recording'].includes(document.body.dataset.state ?? '')) return // recorded — Space does not re-record anything
  if ((e.target as HTMLElement).closest?.('button, a, input, select, textarea')) return
  e.preventDefault()
  btnRecord.click()
})

// a reply to a hologram (the recipient's "Record a reply" button): titled with whom it is for, and the share text
// addresses them. The name comes from the link (?to=…): shown only as text, without control characters, ≤ 40
const query = new URLSearchParams(location.search)
const isReply = query.has('reply')
const replyTo = (query.get('to') ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40)
// The name stays in the nominative (a dative "for Anna" would need declension in ru/uk/be/pl): the title is "Reply with
// a hologram", the line under it — "{name} will see your reply as a hologram"
if (isReply) {
  setText($('record-title'), 'rec.replyTitle')
  if (replyTo) setText($('record-pitch'), 'rec.replyPitch', { name: replyTo })
}
const shareText = () => (isReply ? (replyTo ? t('share.replyTextTo', { name: replyTo }) : t('share.replyText')) : t('share.text'))

$('btn-flip').onclick = async () => {
  state.facing = state.facing === 'user' ? 'environment' : 'user'
  state.stream?.getTracks().forEach((t) => t.stop())
  state.stream = undefined
  try { await ensureCamera() } catch (e) { showCameraError(e) }
}

$('btn-rerecord').onclick = () => {
  // Re-recording without limits: the previous one is simply discarded (docs/04)
  if (recorded.src) URL.revokeObjectURL(recorded.src)
  recorded.pause(); recorded.removeAttribute('src'); recorded.hidden = true
  state.recording = undefined
  state.drafts = {}
  volume?.dispose()
  live.hidden = false
  $('record-controls').hidden = false
  $('recorded-controls').hidden = true
  timerText.textContent = '0:00'
  ring.style.strokeDashoffset = '1'
  setText($('record-hint'), 'rec.hint')
  clearRecordError()
  document.body.dataset.state = 'ready'
}

// Preview pause — one button for both previews (flat and volumetric): video and sound stop, the effect keeps animating
let previewPaused = false
function setPreviewPaused(p: boolean) {
  previewPaused = p
  studio?.setPaused(p)
  volume?.setPaused(p)
  const b = $('btn-preview-pause')
  b.textContent = p ? '▶' : '⏸'
  setAria(b, p ? 'studio.resume' : 'studio.pause')
}
$('btn-preview-pause').onclick = () => setPreviewPaused(!previewPaused)

/** The chosen effect in the middle of its strip — horizontally only (scrollIntoView would also scroll the page) */
function centerTile() {
  const strip = $('effects')
  const el = strip.querySelector<HTMLElement>(`[data-effect="${state.effectId}"]`)
  if (el) strip.scrollLeft = el.offsetLeft - strip.offsetLeft - (strip.clientWidth - el.clientWidth) / 2
}

$('btn-next').onclick = () => {
  if (!state.recording) return
  recorded.pause()
  show('studio')
  studio ??= setupStudio($('preview'), $('effects'), $('knobs'), (id, knobs) => {
    state.effectId = id; state.knobs = knobs; remember({ effect: id }); volume?.setEffect(currentEffect()); updateLockedNote()
  }, state.effectId, $('voice-slot'))
  renderLocks()
  // the chosen tile is in view even if it is the 12th of 14 (the strip remembers the choice between visits)
  centerTile()
  setPreviewPaused(false) // entering the studio — always in motion
  studio.setSource(state.recording.blob, state.facing === 'user')
  studio.setHeight(Number($<HTMLInputElement>('height').value))
  studio.setShape(state.shape)
  studio.setShapeView(state.shapeView)
  studio.setFrameZoom(state.frameZoom)
}

// ---------------- mode, effect, sending ----------------
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
  b.onclick = () => {
    state.mode = b.dataset.mode as 'flat' | 'volumetric'
    for (const o of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
      o.classList.toggle('selected', o === b)
      o.setAttribute('aria-checked', String(o === b))
    }
    void showMode()
  }
}

// ---------------- shape of a flat message ----------------
function selectShape(shape: Shape) {
  state.shape = shape
  remember({ shape })
  for (const b of document.querySelectorAll<HTMLButtonElement>('#shapes [data-shape]')) {
    const on = b.dataset.shape === shape
    b.classList.toggle('selected', on)
    b.setAttribute('aria-checked', String(on))
  }
  studio?.setShape(shape)
  if (state.mode === 'flat') volume?.setShape(shape)
  setShapeView(state.shapeView)
  if (state.recording) void showMode() // shape — immediate 2D preview; silhouette — a draft from the server
}

// ---------------- fitting the video inside the shape ----------------
function setShapeView(v: ShapeView) {
  state.shapeView = clampShapeView(state.shape, v)
  studio?.setShapeView(state.shapeView)
  ;((window as any).__holo ??= {}).shapeView = state.shapeView
  $<HTMLInputElement>('shape-zoom').value = String(state.shapeView.zoom)
  setRaw($('shape-zoom-label'), `${num(state.shapeView.zoom, 1)}×`)
  const show = state.mode === 'flat' && state.shape !== 'silhouette'
  $('shape-fit').hidden = !show
  $('preview').classList.toggle('draggable', show)
}

$<HTMLInputElement>('shape-zoom').oninput = (e) => setShapeView({ ...state.shapeView, zoom: Number((e.target as HTMLInputElement).value) })

{
  // Drag the video under the shape (like an avatar) and pinch to zoom
  const el = $('preview')
  const pts = new Map<number, { x: number; y: number }>()
  let start: { view: ShapeView; x: number; y: number; dist: number } | null = null
  const center = () => { const v = [...pts.values()]; return { x: v.reduce((s, p) => s + p.x, 0) / v.length, y: v.reduce((s, p) => s + p.y, 0) / v.length } }
  const dist = () => { const [a, b] = [...pts.values()]; return b ? Math.hypot(a.x - b.x, a.y - b.y) : 0 }
  const restart = () => { const c = center(); start = pts.size ? { view: { ...state.shapeView }, x: c.x, y: c.y, dist: dist() } : null }
  const active = () => state.mode === 'flat' && state.shape !== 'silhouette'
  el.addEventListener('pointerdown', (e) => { if (!active()) return; el.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); restart() })
  el.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId) || !start) return
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const r = el.getBoundingClientRect()
    const c = center()
    const zoom = start.dist > 0 && pts.size > 1 ? start.view.zoom * (dist() / start.dist) : start.view.zoom
    // the video follows the finger: offset in frame fractions, y — up
    setShapeView({ x: start.view.x + (c.x - start.x) / r.width / zoom, y: start.view.y - (c.y - start.y) / r.height / zoom, zoom })
  })
  const up = (e: PointerEvent) => { pts.delete(e.pointerId); restart() }
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}
for (const s of SHAPES) {
  const b = document.createElement('button')
  b.dataset.shape = s
  setText(b, `shape.${s}` as I18nKey)
  b.setAttribute('role', 'radio')
  b.onclick = () => selectShape(s)
  $('shapes').append(b)
}
selectShape(isShape(saved.shape) ? saved.shape : 'silhouette')

// ---------------- what to cut out ----------------
for (const sub of SUBJECTS) {
  const b = document.createElement('button')
  b.dataset.subject = sub
  b.setAttribute('role', 'radio')
  setText(b, `subject.${sub}` as I18nKey)
  b.onclick = () => { if (state.subject !== sub) { state.subject = sub; remember({ subject: sub }); renderSubject(); if (state.recording) void showMode() } }
  $('subject-buttons').append(b)
}
function renderSubject() {
  for (const b of document.querySelectorAll<HTMLButtonElement>('#subject-buttons [data-subject]')) {
    const on = b.dataset.subject === state.subject
    b.classList.toggle('selected', on)
    b.setAttribute('aria-checked', String(on))
  }
  const hint = state.subject === 'head' ? 'subject.hintHead' : state.subject === 'object' ? 'subject.hintObject' : undefined
  $('subject-hint').hidden = !hint
  if (hint) setText($('subject-hint'), hint)
}
renderSubject()

// ---------------- volume quality (experimental) ----------------
const minutes = (q: Quality) => num(QUALITY[q].minutes, Number.isInteger(QUALITY[q].minutes) ? 0 : 1)
for (const q of QUALITIES) {
  const b = document.createElement('button')
  b.dataset.quality = q
  b.setAttribute('role', 'radio')
  const label = document.createElement('span'), hint = document.createElement('small')
  setText(label, `quality.${q}` as I18nKey)
  // "Ultra" — time depends on the clip length: "up to 30 min", not "≈"
  if (QUALITY[q].upToMinutes) setText(hint, 'quality.upTo', { m: num(QUALITY[q].upToMinutes!) })
  else setText(hint, 'quality.minutes', { m: minutes(q) })
  b.append(label, hint)
  b.onclick = () => { if (state.quality !== q) { state.quality = q; remember({ quality: q }); renderQuality(); void showMode() } }
  $('quality-buttons').append(b)
}
async function renderQuality() {
  const h = await health
  const gpuOk = h.gpu !== false
  for (const b of document.querySelectorAll<HTMLButtonElement>('#quality-buttons [data-quality]')) {
    const q = b.dataset.quality as Quality
    const on = q === state.quality
    b.classList.toggle('selected', on)
    b.setAttribute('aria-checked', String(on))
    // above standard — only with a GPU and downloaded weights
    b.disabled = q !== 'standard' && (!gpuOk || !(h.qualities ?? ['standard']).includes(q))
  }
  if (!gpuOk) setText($('quality-hint'), 'quality.noGpu')
  else if (state.quality === 'standard') setText($('quality-hint'), 'quality.hintStandard')
  else if (QUALITY[state.quality].ultra) setText($('quality-hint'), 'quality.hintUltra')
  else setText($('quality-hint'), 'quality.hintOther', { time: t('quality.minutes', { m: minutes(state.quality) }) })
}
void renderQuality()

// ---------------- server draft: progress and the finished result in 3D ----------------
const DRAFT_TEXT: Record<Mode, { title: I18nKey; failed: I18nKey }> = {
  flat: { title: 'draft.flat.title', failed: 'draft.flat.failed' },
  volumetric: { title: 'draft.volumetric.title', failed: 'draft.volumetric.failed' },
}

/**
 * Which preview is on screen. While the server builds (a 3D build is a minute or more), the flat preview with the chosen
 * effect keeps playing — the person goes on choosing and sees what they choose; the build is a small chip on top.
 * When the draft is ready, the 3D (or the server silhouette) takes the place of the flat preview.
 */
function showPreview(draftReady: boolean) {
  $('preview').hidden = draftReady
  $('volume-preview').hidden = !draftReady
  if (draftReady) { volume?.resume(); return }
  volume?.pause()
  // the flat stand-in for the 3D: no frame shape (the 3D is always the silhouette)
  studio?.setShape(state.mode === 'flat' ? state.shape : 'silhouette')
  studio?.resume()
}

/** The note under the preview: 3D only — "send now, it finishes by itself" while building, "turn it" when ready */
function previewNote(mode: Mode, ready: boolean) {
  $('preview-note').hidden = mode !== 'volumetric'
  $('mode-hint').hidden = mode === 'volumetric' // the "3D is more fun" pitch is for those still on flat
  if (mode === 'volumetric') setText($('preview-note'), ready ? 'studio.previewReady' : 'studio.buildingNote')
}

async function showMode() {
  const mode = state.mode
  // a shape needs no segmentation — an exact 2D preview right away; a flat silhouette with real models comes from the server
  const useDraft = mode === 'volumetric' || (state.shape === 'silhouette' && (await serverSegments))
  if (mode !== state.mode) return
  $('shape-block').hidden = mode !== 'flat' // shape — flat only
  $('quality').hidden = mode !== 'volumetric'
  $('depth-row').hidden = mode !== 'volumetric'
  updateLockedNote()
  setShapeView(state.shapeView)
  $('volume-progress').hidden = true
  if (!useDraft) { showPreview(false); previewNote(mode, false); return }
  volume ??= new VolumePreview($('volume-preview'))
  volume.setPaused(previewPaused)
  ;((window as any).__holo ??= {}).volume = volume
  const rec = state.recording!
  const d = state.drafts[draftKey(mode)]
  const ready = d?.blob === rec.blob && d.status === 'ready'
  previewNote(mode, ready)
  if (ready) { showPreview(true); showDraft(d!); return }
  showPreview(false)
  if (d?.blob === rec.blob && d.status !== 'failed') { draftProgress(mode, 0.1, 'draft.processing'); return }
  await buildDraft(rec, mode)
}

/** Which step the server is on, by its progress (the pipeline's shares, src/worker/pipeline.ts) */
function draftStep(mode: Mode, p: number): I18nKey {
  if (mode === 'flat') return p < 0.8 ? 'draft.step.cut' : 'draft.step.pack'
  return p < 0.3 ? 'draft.step.cut' : p < 0.85 ? 'draft.step.depth' : 'draft.step.pack'
}

/** The finished draft in 3D — with the studio's current effect, size and lift */
function showDraft(d: Draft) {
  volume!.show({ ...d.manifest!, effect: currentEffect(), shape: d.mode === 'flat' ? state.shape : 'silhouette', geometry: { ...d.manifest!.geometry, ...draftGeometry(d) } }, d.atlasUrl!)
}

/**
 * The geometry the friend will get — computed exactly like the server does when serving (app.ts sendManifest):
 * the relief grows with the chosen size and is multiplied by "how 3D", within DEPTH_SCALE_MAX
 */
function draftGeometry(d: Draft) {
  const g = d.manifest!.geometry
  const h = Number($<HTMLInputElement>('height').value)
  let depth = g.world_height_m > 0 ? g.depth_scale * h / g.world_height_m : g.depth_scale
  if (d.mode === 'volumetric') depth = Math.min(DEPTH_SCALE_MAX, depth * state.depthAmount)
  return { world_height_m: h, lift_m: Number($<HTMLInputElement>('lift').value), depth_scale: depth }
}
/** Size or "how 3D" changed: the preview shows it at once (no reprocessing) */
function updatePreviewGeometry() {
  const d = state.drafts[draftKey(state.mode)]
  if (d?.status === 'ready' && d.manifest) volume?.setGeometry(draftGeometry(d))
  else volume?.setHeight(Number($<HTMLInputElement>('height').value))
}

/** Draft progress: the text is a key with substitutions, or a ready string (an error with the server's reason).
 *  etaS — an estimate of the time left, s (undefined — not known yet, no line) */
function draftProgress(mode: Mode, p: number, key: I18nKey | { raw: string }, vars?: Record<string, string | number>, etaS?: number) {
  if (state.mode !== mode) return // another mode's progress does not cover the current view
  const chip = $('volume-progress')
  chip.hidden = false
  chip.classList.toggle('failed', typeof key !== 'string')
  setText($('vp-title'), DRAFT_TEXT[mode].title)
  $('volume-bar').style.width = `${Math.round(p * 100)}%`
  if (typeof key === 'string') setText($('volume-text'), key, vars); else setRaw($('volume-text'), key.raw)
  const eta = $('volume-eta')
  eta.hidden = etaS === undefined
  if (etaS !== undefined) etaS < 60 ? setText(eta, 'draft.etaLess') : setText(eta, 'draft.etaMin', { m: num(Math.ceil(etaS / 60)) })
}

/** Time left: from the pace so far once there is some progress, before that — the quality's typical time */
function etaSeconds(mode: Mode, quality: Quality, shown: number, startedAt: number): number {
  const typical = mode === 'flat' ? 20 : QUALITY[quality].minutes * 60
  if (shown < 0.12) return typical
  const elapsed = (Date.now() - startedAt) / 1000
  return Math.max(5, (elapsed * (1 - shown)) / shown)
}

function cancelDraft(id: string) {
  void fetch(`/api/v1/previews/${id}`, { method: 'DELETE' }).catch(() => {})
}

async function buildDraft(rec: Recording, mode: Mode) {
  const quality = mode === 'volumetric' ? state.quality : 'standard'
  const zoom = state.frameZoom
  const subject = state.subject
  const key = draftKey(mode, quality, zoom, subject)
  const draft: Draft = { mode, quality, blob: rec.blob, status: 'uploading' }
  // The server has one queue: unfinished drafts nobody is looking at are cancelled — the chosen one does not wait for them.
  // Finished ones stay: going back to them needs no recomputation.
  for (const [k, d] of Object.entries(state.drafts)) {
    if (d.status !== 'uploading' && d.status !== 'processing') continue
    delete state.drafts[k]
    if (d.id) cancelDraft(d.id) // still uploading — it cancels itself once it gets an id (stale)
  }
  state.drafts[key] = draft
  // "stale" — re-recorded, or the person is already looking at another mode/quality (its progress is not shown)
  const stale = () => state.drafts[key] !== draft
  const current = () => draftKey(state.mode) === key
  const startedAt = Date.now()
  if (current()) draftProgress(mode, 0.03, 'draft.uploading', undefined, etaSeconds(mode, quality, 0, startedAt))
  try {
    const form = new FormData()
    form.append('video', rec.blob, `circle.${rec.mime.includes('mp4') ? 'mp4' : 'webm'}`)
    form.append('mode', mode)
    form.append('height_m', $<HTMLInputElement>('height').value)
    if (quality !== 'standard') form.append('quality', quality)
    form.append('frame_zoom', String(zoom))
    if (subject !== 'auto') form.append('subject', subject)
    const res = await fetch('/api/v1/previews', { method: 'POST', body: form })
    const body = await res.json().catch(() => ({}))
    if (res.status !== 202) throw new Error(reasonText(body, res.status))
    draft.id = body.id
    draft.status = 'processing'
    // The server reports progress in steps (the model works in chunks): between reports the bar creeps on a little,
    // so a long step does not look frozen; it never runs past the next step's start
    let shown = 0
    for (;;) {
      if (stale()) return cancelDraft(draft.id!)
      const s = await (await fetch(`/api/v1/messages/${draft.id}/status`)).json()
      if (s.status === 'ready') break
      if (s.status === 'failed') throw new Error(reasonText(s))
      const real = Number(s.progress ?? 0)
      const cap = mode === 'flat' ? (real < 0.8 ? 0.79 : 0.98) : real < 0.3 ? 0.29 : real < 0.85 ? 0.84 : 0.98
      shown = Math.max(real, Math.min(cap, shown + (cap - shown) * 0.06))
      if (current()) {
        if (s.status === 'queued') draftProgress(mode, 0.08, 'draft.queued', undefined, etaSeconds(mode, quality, 0, startedAt))
        else draftProgress(mode, 0.1 + 0.85 * shown, draftStep(mode, real), { p: Math.round(shown * 100) }, etaSeconds(mode, quality, shown, startedAt))
      }
      await new Promise((r) => setTimeout(r, 700))
    }
    if (current()) draftProgress(mode, 0.97, 'draft.fetching', undefined, 1)
    const manifest = parseManifest(await (await fetch(`/api/v1/previews/${draft.id}/manifest.json`)).json())
    const atlas = await (await fetch(manifest.atlas.url)).blob()
    if (stale()) return
    Object.assign(draft, { status: 'ready', manifest, atlasUrl: URL.createObjectURL(atlas) })
    if (current()) {
      showPreview(true)
      showDraft(draft)
      $('volume-progress').hidden = true
      previewNote(mode, true)
    }
  } catch (e) {
    if (stale()) return
    draft.status = 'failed'
    draft.reason = isNetworkError(e) ? t('reason.network') : (e as Error).message
    if (current()) draftProgress(mode, 0, { raw: `${t(DRAFT_TEXT[mode].failed)}: ${draft.reason}` })
  }
}

const height = $<HTMLInputElement>('height')
const heightLabel = () => setText($('height-label'), 'studio.meters', { v: num(Number(height.value), 2) })
heightLabel()
height.oninput = () => {
  heightLabel()
  studio?.setHeight(Number(height.value))
  updatePreviewGeometry()
}

// "how 3D": only for the volumetric mode; percent of the relief the models measured
const depthEl = $<HTMLInputElement>('depth')
const depthLabel = () => setRaw($('depth-label'), `${num(Math.round(state.depthAmount * 100))}%`)
depthEl.value = String(state.depthAmount)
depthLabel()
depthEl.oninput = () => {
  state.depthAmount = Number(depthEl.value)
  depthLabel()
  remember({ depth: state.depthAmount })
  updatePreviewGeometry()
}
// framing: the shape preview updates at once; drafts (volume, silhouette) recompute when the finger is released
const frameZoomEl = $<HTMLInputElement>('frame-zoom')
const frameLabel = (z: number) => (z <= 0.02 ? setText($('frame-label'), 'studio.frameWhole') : z >= 0.98 ? setText($('frame-label'), 'studio.frameFill') : setText($('frame-label'), 'studio.framePct', { p: Math.round(z * 100) }))
frameLabel(0)
frameZoomEl.oninput = () => {
  state.frameZoom = Number(frameZoomEl.value)
  frameLabel(state.frameZoom)
  studio?.setFrameZoom(state.frameZoom)
}
frameZoomEl.onchange = () => { if (state.recording) void showMode() }

const lift = $<HTMLInputElement>('lift')
const liftLabel = () => setText($('lift-label'), 'studio.cm', { v: num(Math.round(Number(lift.value) * 100)) })
liftLabel()
// the number in the label follows the language's rules (0,42 / 0.42): redone on a language change
onLang(() => { heightLabel(); liftLabel(); setRaw($('shape-zoom-label'), `${num(state.shapeView.zoom, 1)}×`) })
lift.oninput = () => {
  liftLabel()
  volume?.setLift(Number(lift.value))
}

$('btn-back').onclick = () => { studio?.pause(); volume?.pause(); show('record'); void recorded.play().catch(() => {}) }
$('btn-back').addEventListener('click', () => { (window as any).__holo && ((window as any).__holo.studioReady = false) })

// ---------------- paid effects and qualities (S1): visible at choice time, not a surprise after "Send" ----------------
// The server enforces rights (402); here — only what the person sees: a "Pro" badge, a note under the choice,
// and sending stops in the studio (the recording and all settings stay).
let lockedFeatures = new Set<string>()
async function loadLocks() {
  try {
    const cat = await (await fetch('/api/v2/catalog')).json() as { free?: string[]; products?: { features: string[] }[]; enforced?: boolean }
    if (!cat.enforced) { lockedFeatures = new Set(); return }
    // on the web there is no account: the free set; in the app — what the account has
    const mine = inApp ? ((await (await fetch('/api/v2/me/entitlements')).json()) as { features?: string[] }).features ?? [] : []
    const have = new Set([...(cat.free ?? []), ...mine])
    lockedFeatures = new Set((cat.products ?? []).flatMap((p) => p.features).filter((f) => !have.has(f)))
  } catch { /* offline — no badges; the server still decides */ }
}
const isLocked = (f: string) => lockedFeatures.has(f)
function renderLocks() {
  // free effects first, then the Pro ones (the original order inside each group): what can be sent is what is seen first
  const strip = $('effects')
  const tiles = [...strip.querySelectorAll<HTMLElement>('[data-effect]')]
  for (const b of tiles) b.classList.toggle('locked', isLocked(`effect:${b.dataset.effect}`))
  strip.append(...tiles.filter((b) => !b.classList.contains('locked')), ...tiles.filter((b) => b.classList.contains('locked')))
  centerTile()
  for (const b of document.querySelectorAll<HTMLElement>('#quality-buttons [data-quality]')) b.classList.toggle('locked', isLocked(`quality:${b.dataset.quality}`))
  updateLockedNote()
}
/** What of the current choice is paid: the effect, and the quality for 3D */
function lockedChoice(): { features: string[]; title: string } | null {
  const fx = `effect:${state.effectId}`
  const q = `quality:${state.quality}`
  if (isLocked(fx)) return { features: [fx], title: t('studio.lockedEffect', { name: t(`effect.${state.effectId}` as I18nKey) }) }
  if (state.mode === 'volumetric' && isLocked(q)) return { features: [q], title: t('studio.lockedQuality', { name: t(`quality.${state.quality}` as I18nKey) }) }
  return null
}
/** The app in the stores (the server puts <meta name="holo-app"> on pages when HOLO_APP_* is set): this phone's store */
function appStoreUrl(): string | undefined {
  try {
    const m = JSON.parse(document.querySelector<HTMLMetaElement>('meta[name="holo-app"]')?.content ?? '{}') as { ios?: string; android?: string }
    return /iPhone|iPad|iPod/.test(navigator.userAgent) ? m.ios || undefined : /Android/.test(navigator.userAgent) ? m.android || undefined : m.ios || m.android || undefined
  } catch { return undefined }
}
function updateLockedNote() {
  const l = lockedChoice()
  const note = $('locked-note')
  const wasHidden = note.hidden
  note.hidden = !l
  // the main button says what will happen: "Send with Pro" in the app (it opens the store), "Pro only" on the web
  const send = $<HTMLButtonElement>('btn-send')
  send.classList.toggle('locked-send', !!l)
  setText(send, !l ? 'studio.send' : inApp ? 'studio.sendWithPro' : 'studio.sendLocked')
  if (!l) return
  setRaw($('locked-title'), l.title)
  setText($('locked-text'), inApp ? 'studio.lockedApp' : 'studio.lockedWeb')
  $('btn-open-store').hidden = !inApp
  const store = inApp ? undefined : appStoreUrl()
  const app = $<HTMLAnchorElement>('btn-open-app')
  app.hidden = !store
  if (store) app.href = store
  // without the app or the store, "choose a free one" is the way forward — it is the main button then
  $('btn-pick-free').classList.toggle('primary', !inApp && !store)
  // just picked a paid one: the note comes into view (above the sticky Send bar, not under it)
  if (wasHidden && !$('screen-studio').hidden) note.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}
function pointAtLocked() {
  const note = $('locked-note')
  note.classList.remove('flash')
  void note.offsetWidth // restart the animation
  note.classList.add('flash')
  note.scrollIntoView({ behavior: 'smooth', block: 'center' })
}
$('btn-pick-free').onclick = () => {
  if (isLocked(`effect:${state.effectId}`)) studio?.selectEffect(DEFAULT_EFFECT)
  if (state.mode === 'volumetric' && isLocked(`quality:${state.quality}`)) { state.quality = 'standard'; remember({ quality: 'standard' }); void renderQuality(); void showMode() }
  updateLockedNote()
}
$('btn-open-store').onclick = () => { const l = lockedChoice(); toApp({ type: 'holo:locked', features: l?.features ?? [], products: [] }) }
void loadLocks().then(renderLocks)

// ---------------- reset per section ----------------
for (const b of document.querySelectorAll<HTMLElement>('[data-reset]')) {
  b.onclick = () => {
    if (b.dataset.reset === 'fx') studio?.resetFx()
    else if (b.dataset.reset === 'voice') studio?.resetVoice()
    else {
      height.value = '0.42'; height.dispatchEvent(new Event('input'))
      lift.value = '0'; lift.dispatchEvent(new Event('input'))
      const zoomChanged = state.frameZoom !== 0
      frameZoomEl.value = '0'; frameZoomEl.dispatchEvent(new Event('input'))
      const subjectChanged = state.subject !== DEFAULT_SUBJECT
      state.subject = DEFAULT_SUBJECT; remember({ subject: DEFAULT_SUBJECT }); renderSubject()
      const qualityChanged = state.quality !== 'standard'
      state.quality = 'standard'; remember({ quality: 'standard' }); void renderQuality()
      if (state.recording && (zoomChanged || subjectChanged || qualityChanged)) void showMode()
    }
  }
}

// ---------------- sending ----------------
/** In the app there is no lifetime list — only "one-time"; on the web — the chosen lifetime */
const lifetime = () => (inApp ? ($<HTMLInputElement>('once').checked ? 'once' : 'days_7') : $<HTMLSelectElement>('lifetime').value)

/** Back to the studio with everything as it was: previews run again (sending paused them) */
function backToStudio() {
  show('studio')
  studio?.resume()
  volume?.resume()
}
$('btn-back-studio').onclick = backToStudio

$('btn-send').onclick = async () => {
  const rec = state.recording
  if (!rec) return
  // a paid choice: stop here — try it, but send a free one or with Pro (the server would answer 402 anyway).
  // In the app "Send with Pro" opens the store; on the web the note shows the way (a free one, or the app)
  const locked = lockedChoice()
  if (locked) {
    pointAtLocked()
    if (inApp) toApp({ type: 'holo:locked', features: locked.features, products: [] })
    return
  }
  // what the friend will get: a frame of the studio preview, before the previews stop (shown on top of the next screen)
  const still = studio?.snapshot()
  studio?.pause()
  volume?.pause()
  const btn = $<HTMLButtonElement>('btn-send')
  btn.disabled = true
  $('send-error').textContent = ''
  const form = new FormData()
  const draft = state.drafts[draftKey(state.mode)]
  // the draft is already building or ready — send it, without uploading and processing again
  if (draft?.id && draft.blob === rec.blob && draft.status !== 'failed') form.append('preview_id', draft.id)
  else {
    if (state.mode === 'volumetric' && state.quality !== 'standard') form.append('quality', state.quality)
    form.append('frame_zoom', String(state.frameZoom))
    if (state.subject !== 'auto') form.append('subject', state.subject)
    form.append('video', rec.blob, `circle.${rec.mime.includes('mp4') ? 'mp4' : 'webm'}`)
  }
  form.append('mode', state.mode)
  form.append('effect_id', state.effectId)
  form.append('effect', JSON.stringify(applyKnobs(state.effectId, state.knobs)))
  form.append('lifetime', lifetime())
  form.append('lang', lang()) // the link card in messengers — in the sender's language
  const name = inApp ? '' : $<HTMLInputElement>('sender-name').value.trim()
  if (name) form.append('sender_name', name)
  form.append('height_m', height.value)
  form.append('lift_m', lift.value)
  if (state.mode === 'volumetric' && state.depthAmount !== DEFAULT_DEPTH_AMOUNT) form.append('depth_amount', String(state.depthAmount))
  form.append('shape', state.mode === 'flat' ? state.shape : 'silhouette')
  if (state.mode === 'flat' && state.shape !== 'silhouette') {
    form.append('shape_x', String(state.shapeView.x))
    form.append('shape_y', String(state.shapeView.y))
    form.append('shape_zoom', String(state.shapeView.zoom))
  }
  show('sent')
  resetSentScreen()
  if (still) { $<HTMLImageElement>('sent-still').src = still; $('sent-preview').hidden = false }
  setProgress(0.02, 'sent.upload')
  let res: Response | undefined
  try {
    res = await fetch('/api/v1/messages', { method: 'POST', body: form })
    const body = await res.json().catch(() => ({}))
    if (res.status === 402) {
      // the server knows better (rights changed, an old page): back to the studio, the choice is pointed out
      toApp({ type: 'holo:locked', features: body.features ?? [], products: body.products ?? [] })
      for (const f of (body.features ?? []) as string[]) lockedFeatures.add(f)
      backToStudio()
      renderLocks()
      pointAtLocked()
      return
    }
    if (res.status !== 202) throw new Error(reasonText(body, res.status))
    toApp({ type: 'holo:sent', id: body.id, token: body.token, url: body.url, delete_key: body.delete_key, lifetime: lifetime(), mode: state.mode, effect: state.effectId })
    showLink(body.url, body.qr_url)
    await pollStatus(body.id)
    toApp({ type: 'holo:ready', id: body.id })
  } catch (e) {
    setText($('sent-title'), 'sent.failed')
    // the error is the only status: no "Uploading" next to it
    $('sent-progress').hidden = true
    $('sent-recover').hidden = false
    if (isNetworkError(e)) setText($('sent-error'), 'reason.network')
    else setRaw($('sent-error'), (e as Error).message)
  } finally {
    btn.disabled = false
  }
}

function resetSentScreen() {
  setText($('sent-title'), inApp ? 'sent.sentApp' : 'sent.sending')
  $('sent-progress').hidden = false
  $('sent-bar').hidden = false
  $('sent-recover').hidden = true
  $('link-actions').hidden = true
  $('qr-box').hidden = true
  $<HTMLDetailsElement>('qr-box').open = false
  $('link-hint').hidden = true
  $('sent-preview').hidden = true
  setRaw($('sent-error'), '')
  document.body.dataset.state = 'sending'
}

function setProgress(p: number, key: I18nKey, vars?: Record<string, string | number>) {
  $('progress-bar').style.width = `${Math.round(p * 100)}%`
  // done is said in words — a full bar next to "ready ✓" is noise
  $('sent-bar').hidden = p >= 1
  setText($('progress-text'), key, vars)
}

function showLink(url: string, qrUrl: string) {
  // in the app the chat takes it from here: no link, QR or share sheet
  if (inApp) { setText($('sent-title'), 'sent.sentApp'); return }
  $<HTMLInputElement>('link').value = url
  // the link as people read it: the message code, not the host (the full address is what gets copied and shared)
  setRaw($('link-short'), `…/m/${url.split('/m/')[1] ?? ''}`)
  $('link-actions').hidden = false
  $('link-box').hidden = false
  setText($('link-expiry'), `sent.expires.${lifetime()}` as I18nKey)
  setText($('btn-share'), isReply ? 'sent.sendReply' : 'sent.sendToFriend')
  // a reply goes back into an existing chat — no QR; otherwise the QR is one tap away, not a block on the screen
  if (!isReply) {
    const qr = $<HTMLImageElement>('qr')
    // via fetch, not <img src>: an image cannot carry the ngrok header
    void fetch(qrUrl).then((r) => r.blob()).then((b) => { qr.src = URL.createObjectURL(b) }).catch(() => { qr.src = qrUrl })
    qr.hidden = false
    $('qr-box').hidden = false
  }
  // ready-made text in the sender's language: a bare link in a chat gets opened less often
  const text = shareText()
  $<HTMLAnchorElement>('share-telegram').href = `https://t.me/share/url?${new URLSearchParams({ url, text })}`
  $<HTMLAnchorElement>('share-whatsapp').href = `https://wa.me/?${new URLSearchParams({ text: `${text} ${url}` })}`
  setText($('sent-title'), 'sent.ready')
}

async function pollStatus(id: string) {
  // 2 s, after a minute — slowing down to 10 s (docs/08)
  const t0 = Date.now()
  let delay = 2000
  for (;;) {
    const res = await fetch(`/api/v1/messages/${id}/status`)
    const s = await res.json()
    if (s.status === 'ready') {
      setProgress(1, 'sent.done')
      document.body.dataset.state = 'ready-sent'
      return
    }
    if (s.status === 'failed') { toApp({ type: 'holo:failed', id }); throw new Error(reasonText(s)) }
    // the link title stays "ready"; the hologram's own status has its own line
    if (s.status === 'queued') setProgress(0.08, inApp ? 'sent.sentAppHint' : 'sent.queuedLong')
    else setProgress(0.1 + 0.9 * (s.progress ?? 0), inApp ? 'sent.sentAppHint' : 'sent.preparing', { p: Math.round((s.progress ?? 0) * 100) })
    if (Date.now() - t0 > 60_000) delay = Math.min(10_000, delay * 1.5)
    await new Promise((r) => setTimeout(r, delay))
  }
}

$('btn-copy').onclick = async () => {
  const input = $<HTMLInputElement>('link')
  let ok = false
  try { await navigator.clipboard.writeText(input.value); ok = true }
  catch { input.select(); ok = document.execCommand('copy') } // no clipboard access — the old way; same confirmation
  if (!ok) return
  setText($('btn-copy'), 'sent.copied')
  setTimeout(() => setText($('btn-copy'), 'sent.copy'), 2000)
}
// one main action: the system share sheet (phones); without it (computers) — the link is copied, ready to paste
// (Telegram and WhatsApp are right below either way)
$('btn-share').onclick = async () => {
  const url = $<HTMLInputElement>('link').value
  if (typeof navigator.share === 'function') { void navigator.share({ title: t('sent.shareTitle'), text: shareText(), url }).catch(() => {}); return }
  try { await navigator.clipboard.writeText(`${shareText()} ${url}`) } catch { return }
  const b = $('btn-share')
  setText(b, 'sent.linkCopiedShare')
  setTimeout(() => setText(b, isReply ? 'sent.sendReply' : 'sent.sendToFriend'), 2500)
}
{
  const box = $<HTMLDetailsElement>('qr-box')
  box.addEventListener('toggle', () => setText($('qr-toggle'), box.open ? 'sent.hideQr' : 'sent.showQr'))
}
$('btn-new').onclick = () => { location.href = '/' }

// link lifetime — remembered too
{
  const el = $<HTMLSelectElement>('lifetime')
  if (saved.lifetime && LIFETIMES.includes(saved.lifetime)) el.value = saved.lifetime
  el.onchange = () => remember({ lifetime: el.value })
}

// sender name — remembered on this device (localStorage may be unavailable — then simply not remembered);
// under the field — how the friend will see the link, so the name is clearly worth typing
{
  const el = $<HTMLInputElement>('sender-name')
  const preview = () => {
    const name = el.value.trim()
    $('name-preview').hidden = !name
    if (name) setText($('name-preview'), 'studio.nameHint', { text: t('view.from', { name }) })
  }
  try { el.value = localStorage.getItem('holo.name') ?? '' } catch { /* private mode */ }
  el.oninput = () => { try { localStorage.setItem('holo.name', el.value.trim()) } catch { /* no harm */ } preview() }
  preview()
}

// The lifetime has one control per place: the list on the web, the "one-time" chip in the app — the other is removed,
// so the two can never disagree
if (inApp) $('fold-link').remove(); else $('once-toggle').remove()

// In the app (?app=1): the app shell has its own header, knows the sender and the recipient — no web-only parts
if (inApp) {
  document.body.classList.add('in-app')
  $('prefs').hidden = true
  for (const el of document.querySelectorAll<HTMLElement>('.web-only')) el.hidden = true
  for (const el of document.querySelectorAll<HTMLElement>('.app-only')) el.hidden = false
  $<HTMLInputElement>('once').checked = saved.lifetime === 'once'
  $<HTMLInputElement>('once').onchange = (e) => remember({ lifetime: (e.target as HTMLInputElement).checked ? 'once' : 'days_7' })
  // who it is for: the app passes the chat's name (?to=@anna / a group title) — "Hologram → @anna" on both screens
  if (!isReply) {
    const title = $('record-title')
    if (replyTo) { setText(title, 'app.holoTo', { name: replyTo }); setText($('to-line'), 'app.holoTo', { name: replyTo }); $('to-line').hidden = false }
    else setText(title, 'app.holoTitle')
  }
  $('btn-new').hidden = true
}

document.body.dataset.state = 'ready'
show('record')

// Check C2 (tests/e2e/studio.e2e.ts): scanlines in world coordinates
;((window as any).__holo ??= {}).scanlineProbe = scanlineProbe
;((window as any).__holo ??= {}).voiceFx = voiceFx // voice resynthesis check (tests/e2e/voice.e2e.ts)
