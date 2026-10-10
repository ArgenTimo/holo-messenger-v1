import { inApp, toApp } from '../net' // первым: заголовок для ngrok на всех запросах
import { CircleRecorder, MIN_S, MAX_S, openCamera, NoAudioError, type Recording } from './recorder'
import { DEFAULT_EFFECT, NEUTRAL_KNOBS, applyKnobs, isEffectId, type EffectId, type StudioKnobs } from '../../shared/effects'
import { setupStudio, type Studio } from './studio'
import { scanlineProbe } from '../scene/scanline-probe'
import * as voiceFx from '../audio/voice-fx'
import { VolumePreview } from '../scene/volume-preview'
import { parseManifest, SHAPES, DEFAULT_SHAPE_VIEW, isShape, type Manifest, type Shape, type ShapeView } from '../../shared/manifest'
import { clampShapeView } from '../../shared/shape-view'
import { QUALITIES, QUALITY, isQuality, type Quality } from '../../shared/quality'
import { SUBJECTS, DEFAULT_SUBJECT, isSubject, type Subject } from '../../shared/subject'
import { t, num, lang, setText, setAria, setRaw, applyDom, onLang, type I18nKey } from '../i18n'
import { initTheme, mountPrefs } from '../ui/prefs'
import { MIN_DURATION_S, MAX_DURATION_S } from '../../shared/limits'

initTheme()
applyDom()
mountPrefs(document.getElementById('prefs')!)

/** Причина отказа сервера — на языке человека: по коду, иначе как прислал сервер */
/** fetch без сети падает TypeError («Failed to fetch», «Load failed» у Safari) — человеку нужен не он */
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

// Студия помнит выбор между заходами (на этом устройстве): эффект, форма, срок ссылки, качество.
// Режим не помнится — «объёмный» запускал бы пересчёт на GPU на каждую новую запись; «Ультра» — тоже (до получаса).
const STUDIO_PREFS = 'holo.studio'
const saved: { effect?: string; shape?: string; lifetime?: string; quality?: string; subject?: string } = (() => {
  try { return JSON.parse(localStorage.getItem(STUDIO_PREFS) ?? '{}') ?? {} } catch { return {} }
})()
const remember = (patch: typeof saved) => {
  Object.assign(saved, patch)
  try { localStorage.setItem(STUDIO_PREFS, JSON.stringify(saved)) } catch { /* приватный режим — не запомним */ }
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
  /** кадр: 0 — весь (по умолчанию), 1 — заполнение */
  frameZoom: 0,
  /** Черновики на сервере для текущей записи — по режиму. Готовый черновик и уходит при отправке */
  /** ключ — режим, у объёмного ещё и качество: каждый пересчёт помнится */
  drafts: {} as Record<string, Draft>,
  quality: (isQuality(saved.quality) && !QUALITY[saved.quality].ultra ? saved.quality : 'standard') as Quality,
  /** что вырезать (shared/subject.ts): помнится — «голова» для калибровки, «предмет» для товаров */
  subject: (isSubject(saved.subject) ? saved.subject : DEFAULT_SUBJECT) as Subject,
}
type Mode = 'flat' | 'volumetric'
interface Draft { mode: Mode; quality: Quality; blob: Blob; id?: string; status: 'uploading' | 'processing' | 'ready' | 'failed'; reason?: string; atlasUrl?: string; manifest?: Manifest }
let studio: Studio | undefined
// Настоящая сегментация на сервере → плоский результат — силуэт, а не круг. Превью тогда тоже с сервера.
const health = fetch('/api/v1/health').then((r) => r.json()).catch(() => ({})) as Promise<{ segmentation?: string; gpu?: boolean | string; qualities?: Quality[] }>
const serverSegments = health.then((h) => !!h.segmentation && h.segmentation !== 'box')
const draftKey = (mode: Mode, quality: Quality = state.quality, zoom = state.frameZoom, subject = state.subject) => `${mode === 'volumetric' ? `volumetric:${quality}` : 'flat'}:${zoom}:${subject}`
let volume: VolumePreview | undefined
const currentEffect = () => ({ id: state.effectId, params: applyKnobs(state.effectId, state.knobs) })

function show(id: 'record' | 'studio' | 'sent') {
  for (const s of document.querySelectorAll<HTMLElement>('.screen')) s.hidden = s.id !== `screen-${id}`
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

// ---------------- запись ----------------
const live = $<HTMLVideoElement>('live')
const recorded = $<HTMLVideoElement>('recorded')
const circle = $('circle')
const ring = $('ring-progress')
const btnRecord = $<HTMLButtonElement>('btn-record')
const recordError = $('record-error')

const recorder = new CircleRecorder(
  (s) => { $('timer').textContent = fmt(s); ring.style.strokeDashoffset = String(1 - Math.min(1, s / MAX_S)) },
  () => void stopRecording(),
)

async function ensureCamera() {
  if (state.stream) return state.stream
  state.stream = await openCamera(state.facing)
  live.srcObject = state.stream
  live.classList.toggle('mirror', state.facing === 'user')
  return state.stream
}

async function startRecording() {
  setRaw(recordError, '')
  try {
    const stream = await ensureCamera()
    recorder.start(stream)
  } catch (e) {
    if (e instanceof NoAudioError) setText(recordError, 'rec.noMic')
    else if ((e as Error).name === 'NotAllowedError') setText(recordError, 'rec.noAccess')
    else setText(recordError, 'rec.cameraFailed', { msg: (e as Error).message })
    state.stream?.getTracks().forEach((t) => t.stop())
    state.stream = undefined
    return
  }
  circle.classList.add('recording')
  setText(btnRecord, 'rec.stop')
  navigator.vibrate?.(30) // отклик: запись пошла
  $<HTMLButtonElement>('btn-flip').disabled = true
  document.body.dataset.state = 'recording'
}

async function stopRecording() {
  if (!recorder.recording) return
  const rec = await recorder.stop()
  circle.classList.remove('recording')
  setText(btnRecord, 'rec.record')
  navigator.vibrate?.([20, 40, 20])
  $<HTMLButtonElement>('btn-flip').disabled = false
  if (rec.seconds < MIN_S) {
    setText(recordError, 'rec.tooShort', { n: MIN_S })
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
// пробел на компьютере — записать/стоп, пока на экране записи (на кнопке и в поле пробел делает своё)
addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.repeat || $('screen-record').hidden) return
  if (!['ready', 'recording'].includes(document.body.dataset.state ?? '')) return // записано — пробел ничего не перезаписывает
  if ((e.target as HTMLElement).closest?.('button, a, input, select, textarea')) return
  e.preventDefault()
  btnRecord.click()
})

// ответ на голограмму (кнопка «Записать ответ» у получателя): так и называется, и текст «поделиться» — про ответ
const isReply = new URLSearchParams(location.search).has('reply')
if (isReply) setText(document.querySelector('#screen-record h1')!, 'rec.replyTitle')
const shareText = () => t(isReply ? 'share.replyText' : 'share.text')

$('btn-flip').onclick = async () => {
  state.facing = state.facing === 'user' ? 'environment' : 'user'
  state.stream?.getTracks().forEach((t) => t.stop())
  state.stream = undefined
  try { await ensureCamera() } catch (e) { setRaw(recordError, (e as Error).message) }
}

$('btn-rerecord').onclick = () => {
  // Перезапись без ограничений: предыдущая просто выбрасывается (docs/04)
  if (recorded.src) URL.revokeObjectURL(recorded.src)
  recorded.pause(); recorded.removeAttribute('src'); recorded.hidden = true
  state.recording = undefined
  state.drafts = {}
  volume?.dispose()
  live.hidden = false
  $('record-controls').hidden = false
  $('recorded-controls').hidden = true
  $('timer').textContent = '0:00'
  ring.style.strokeDashoffset = '1'
  setText($('record-hint'), 'rec.hint')
  document.body.dataset.state = 'ready'
}

// Пауза превью — одна кнопка на оба превью (плоское и объёмное): видео и звук стоят, эффект живёт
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

$('btn-next').onclick = () => {
  if (!state.recording) return
  recorded.pause()
  show('studio')
  studio ??= setupStudio($('preview'), $('effects'), $('knobs'), (id, knobs) => { state.effectId = id; state.knobs = knobs; remember({ effect: id }); volume?.setEffect(currentEffect()) }, state.effectId)
  setPreviewPaused(false) // в студию — всегда с движением
  studio.setSource(state.recording.blob, state.facing === 'user')
  studio.setHeight(Number($<HTMLInputElement>('height').value))
  studio.setShape(state.shape)
  studio.setShapeView(state.shapeView)
  studio.setFrameZoom(state.frameZoom)
}

// ---------------- режим, эффект, отправка ----------------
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

// ---------------- форма плоского сообщения ----------------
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
  if (state.recording) void showMode() // форма — сразу 2D-превью; силуэт — черновик с сервера
}

// ---------------- подгонка видео внутри формы ----------------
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
  // Перетаскивание видео под формой (как аватарку) и щипок — масштаб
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
    // видео едет за пальцем: сдвиг в долях кадра, y — вверх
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

// ---------------- что вырезать ----------------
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

// ---------------- качество объёма (эксперимент) ----------------
const minutes = (q: Quality) => num(QUALITY[q].minutes, Number.isInteger(QUALITY[q].minutes) ? 0 : 1)
for (const q of QUALITIES) {
  const b = document.createElement('button')
  b.dataset.quality = q
  b.setAttribute('role', 'radio')
  const label = document.createElement('span'), hint = document.createElement('small')
  setText(label, `quality.${q}` as I18nKey)
  // «Ультра» — время зависит от длины ролика: «до 30 мин», а не «≈»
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
    // выше обычного — только с видеокартой и скачанными весами
    b.disabled = q !== 'standard' && (!gpuOk || !(h.qualities ?? ['standard']).includes(q))
  }
  if (!gpuOk) setText($('quality-hint'), 'quality.noGpu')
  else if (state.quality === 'standard') setText($('quality-hint'), 'quality.hintStandard')
  else if (QUALITY[state.quality].ultra) setText($('quality-hint'), 'quality.hintUltra')
  else setText($('quality-hint'), 'quality.hintOther', { time: t('quality.minutes', { m: minutes(state.quality) }) })
}
void renderQuality()

// ---------------- черновик на сервере: прогресс и готовый результат в 3D ----------------
const DRAFT_TEXT: Record<Mode, { title: I18nKey; failed: I18nKey }> = {
  flat: { title: 'draft.flat.title', failed: 'draft.flat.failed' },
  volumetric: { title: 'draft.volumetric.title', failed: 'draft.volumetric.failed' },
}

async function showMode() {
  const mode = state.mode
  // форме сегментация не нужна — сразу точное 2D-превью; силуэт плоского с настоящими моделями — с сервера
  const useDraft = mode === 'volumetric' || (state.shape === 'silhouette' && (await serverSegments))
  if (mode !== state.mode) return
  $('preview').hidden = useDraft
  $('volume-preview').hidden = !useDraft
  $('preview-note').hidden = mode !== 'volumetric'
  $('shapes').hidden = mode !== 'flat' // форма — только у плоского
  $('quality').hidden = mode !== 'volumetric'
  setShapeView(state.shapeView)
  $('volume-progress').hidden = true
  volume?.pause()
  if (!useDraft) return
  volume ??= new VolumePreview($('volume-preview'))
  volume.setPaused(previewPaused)
  ;((window as any).__holo ??= {}).volume = volume
  const rec = state.recording!
  const d = state.drafts[draftKey(mode)]
  if (d?.blob === rec.blob && d.status !== 'failed') {
    if (d.status === 'ready') showDraft(d)
    else draftProgress(mode, 0.1, 'draft.processing')
    return
  }
  await buildDraft(rec, mode)
}

/** Готовый черновик в 3D — с текущими эффектом, размером и подъёмом из студии */
function showDraft(d: Draft) {
  const h = Number($<HTMLInputElement>('height').value)
  volume!.show({ ...d.manifest!, effect: currentEffect(), shape: d.mode === 'flat' ? state.shape : 'silhouette', geometry: { ...d.manifest!.geometry, world_height_m: h, lift_m: Number($<HTMLInputElement>('lift').value) } }, d.atlasUrl!)
}

/** Прогресс черновика: текст — ключ с подстановками, либо готовая строка (ошибка с причиной от сервера) */
function draftProgress(mode: Mode, p: number, key: I18nKey | { raw: string }, vars?: Record<string, string | number>) {
  if (state.mode !== mode) return // прогресс другого режима не перекрывает текущий вид
  $('volume-progress').hidden = false
  setText($('vp-title'), DRAFT_TEXT[mode].title)
  $('volume-bar').style.width = `${Math.round(p * 100)}%`
  if (typeof key === 'string') setText($('volume-text'), key, vars); else setRaw($('volume-text'), key.raw)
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
  // Очередь на сервере одна: недостроенные черновики, которые уже не смотрят, отменяем — выбранный не ждёт их.
  // Готовые остаются: назад к ним — без пересчёта.
  for (const [k, d] of Object.entries(state.drafts)) {
    if (d.status !== 'uploading' && d.status !== 'processing') continue
    delete state.drafts[k]
    if (d.id) cancelDraft(d.id) // ещё грузится — отменит сам, когда получит id (stale)
  }
  state.drafts[key] = draft
  // «устарел» — перезаписали, или человек уже смотрит другой режим/качество (прогресс этого не показываем)
  const stale = () => state.drafts[key] !== draft
  const current = () => draftKey(state.mode) === key
  if (current()) draftProgress(mode, 0.03, 'draft.uploading')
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
    for (;;) {
      if (stale()) return cancelDraft(draft.id!)
      const s = await (await fetch(`/api/v1/messages/${draft.id}/status`)).json()
      if (s.status === 'ready') break
      if (s.status === 'failed') throw new Error(reasonText(s))
      if (current()) draftProgress(mode, 0.1 + 0.85 * (s.progress ?? 0), s.status === 'queued' ? 'draft.queued' : 'draft.progress', { p: Math.round((s.progress ?? 0) * 100) })
      await new Promise((r) => setTimeout(r, 700))
    }
    if (current()) draftProgress(mode, 0.97, 'draft.fetching')
    const manifest = parseManifest(await (await fetch(`/api/v1/previews/${draft.id}/manifest.json`)).json())
    const atlas = await (await fetch(manifest.atlas.url)).blob()
    if (stale()) return
    Object.assign(draft, { status: 'ready', manifest, atlasUrl: URL.createObjectURL(atlas) })
    if (current()) {
      showDraft(draft)
      $('volume-progress').hidden = true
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
  volume?.setHeight(Number(height.value))
}
// кадр: превью формы — сразу; черновики (объём, силуэт) — пересчёт, когда палец отпущен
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
// число в подписи — по правилам языка (0,42 / 0.42): при смене языка — заново
onLang(() => { heightLabel(); liftLabel(); setRaw($('shape-zoom-label'), `${num(state.shapeView.zoom, 1)}×`) })
lift.oninput = () => {
  liftLabel()
  volume?.setLift(Number(lift.value))
}

$('btn-back').onclick = () => { studio?.pause(); volume?.pause(); show('record'); void recorded.play().catch(() => {}) }
$('btn-back').addEventListener('click', () => { (window as any).__holo && ((window as any).__holo.studioReady = false) })

$('btn-send').onclick = async () => {
  const rec = state.recording
  if (!rec) return
  studio?.pause()
  volume?.pause()
  const btn = $<HTMLButtonElement>('btn-send')
  btn.disabled = true
  $('send-error').textContent = ''
  const form = new FormData()
  const draft = state.drafts[draftKey(state.mode)]
  // черновик уже строится или готов — отправляем его же, без повторной загрузки и обработки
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
  form.append('lifetime', $<HTMLSelectElement>('lifetime').value)
  form.append('lang', lang()) // карточка ссылки в мессенджере — на языке отправителя
  const name = $<HTMLInputElement>('sender-name').value.trim()
  if (name) form.append('sender_name', name)
  form.append('height_m', height.value)
  form.append('lift_m', lift.value)
  form.append('shape', state.mode === 'flat' ? state.shape : 'silhouette')
  if (state.mode === 'flat' && state.shape !== 'silhouette') {
    form.append('shape_x', String(state.shapeView.x))
    form.append('shape_y', String(state.shapeView.y))
    form.append('shape_zoom', String(state.shapeView.zoom))
  }
  show('sent')
  setProgress(0.02, 'sent.upload')
  try {
    const res = await fetch('/api/v1/messages', { method: 'POST', body: form })
    const body = await res.json().catch(() => ({}))
    if (res.status === 402) toApp({ type: 'holo:locked', features: body.features ?? [], products: body.products ?? [] })
    if (res.status !== 202) throw new Error(reasonText(body, res.status))
    toApp({ type: 'holo:sent', id: body.id, token: body.token, url: body.url, delete_key: body.delete_key, lifetime: $<HTMLSelectElement>('lifetime').value, mode: state.mode, effect: state.effectId })
    showLink(body.url, body.qr_url)
    await pollStatus(body.id)
    toApp({ type: 'holo:ready', id: body.id })
  } catch (e) {
    setText($('sent-title'), 'sent.failed')
    if (isNetworkError(e)) setText($('sent-error'), 'reason.network')
    else setRaw($('sent-error'), (e as Error).message)
  } finally {
    btn.disabled = false
  }
}

function setProgress(p: number, key: I18nKey, vars?: Record<string, string | number>) {
  $('progress-bar').style.width = `${Math.round(p * 100)}%`
  setText($('progress-text'), key, vars)
}

function showLink(url: string, qrUrl: string) {
  $<HTMLInputElement>('link').value = url
  $('link-box').hidden = false
  $('link-hint').hidden = false
  const qr = $<HTMLImageElement>('qr')
  // через fetch, а не <img src>: картинке не добавить заголовок для ngrok
  void fetch(qrUrl).then((r) => r.blob()).then((b) => { qr.src = URL.createObjectURL(b) }).catch(() => { qr.src = qrUrl })
  qr.hidden = false
  // готовый текст на языке отправителя: голую ссылку в чате открывают реже
  if ('share' in navigator) $('btn-share').hidden = false
  else {
    const text = shareText()
    $<HTMLAnchorElement>('share-telegram').href = `https://t.me/share/url?${new URLSearchParams({ url, text })}`
    $<HTMLAnchorElement>('share-whatsapp').href = `https://wa.me/?${new URLSearchParams({ text: `${text} ${url}` })}`
    $('share-direct').hidden = false
  }
  setText($('sent-title'), 'sent.ready')
}

async function pollStatus(id: string) {
  // 2 с, после минуты — замедление до 10 с (docs/08)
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
    setProgress(0.1 + 0.9 * (s.progress ?? 0), s.status === 'queued' ? 'sent.queued' : 'sent.progress', { p: Math.round((s.progress ?? 0) * 100) })
    if (Date.now() - t0 > 60_000) delay = Math.min(10_000, delay * 1.5)
    await new Promise((r) => setTimeout(r, delay))
  }
}

$('btn-copy').onclick = async () => {
  const input = $<HTMLInputElement>('link')
  let ok = false
  try { await navigator.clipboard.writeText(input.value); ok = true }
  catch { input.select(); ok = document.execCommand('copy') } // нет доступа к буферу — старый способ; подтверждение то же
  if (!ok) return
  setText($('btn-copy'), 'sent.copied')
  setTimeout(() => setText($('btn-copy'), 'sent.copy'), 2000)
}
$('btn-share').onclick = () => { void navigator.share?.({ title: t('sent.shareTitle'), text: shareText(), url: $<HTMLInputElement>('link').value }).catch(() => {}) }
$('btn-new').onclick = () => { location.href = '/' }

// срок ссылки — тоже запоминается
{
  const el = $<HTMLSelectElement>('lifetime')
  if (saved.lifetime && LIFETIMES.includes(saved.lifetime)) el.value = saved.lifetime
  el.onchange = () => remember({ lifetime: el.value })
}

// имя отправителя — запоминается на этом устройстве (localStorage может быть недоступен — тогда просто не запомним)
{
  const el = $<HTMLInputElement>('sender-name')
  try { el.value = localStorage.getItem('holo.name') ?? '' } catch { /* приватный режим */ }
  el.oninput = () => { try { localStorage.setItem('holo.name', el.value.trim()) } catch { /* не беда */ } }
}

// В эмуляторе приложения (docs/mobile/08): замок на том, чего у аккаунта нет. Только подсказка — закрывает сервер (402)
if (inApp) {
  void fetch('/api/v2/me/entitlements').then((r) => r.json()).then(async (mine: { features?: string[] }) => {
    const cat = await (await fetch('/api/v2/catalog')).json() as { products: { features: string[] }[]; enforced?: boolean }
    if (!cat.enforced) return
    const have = new Set(mine.features ?? [])
    const locked = [...new Set(cat.products.flatMap((p) => p.features))].filter((f) => !have.has(f))
    const sel = locked.map((f) => { const [k, id] = f.split(':'); return `[data-${k === 'quality' ? 'quality' : 'effect'}="${CSS.escape(id)}"]` })
    if (!sel.length) return
    const style = document.createElement('style')
    style.textContent = `${sel.map((x) => `${x}::after`).join(',')}{content:"🔒";margin-inline-start:4px;font-size:.85em}`
    document.head.append(style)
  }).catch(() => {})
}

document.body.dataset.state = 'ready'
show('record')

// Проверка C2 (tests/e2e/studio.e2e.ts): полосы развёртки в мировых координатах
;((window as any).__holo ??= {}).scanlineProbe = scanlineProbe
;((window as any).__holo ??= {}).voiceFx = voiceFx // проверка ресинтеза голоса (tests/e2e/voice.e2e.ts)
