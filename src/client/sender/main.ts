import '../net' // первым: заголовок для ngrok на всех запросах
import { CircleRecorder, MIN_S, MAX_S, openCamera, NoAudioError, type Recording } from './recorder'
import { DEFAULT_EFFECT, NEUTRAL_KNOBS, applyKnobs, type EffectId, type StudioKnobs } from '../../shared/effects'
import { setupStudio, type Studio } from './studio'
import { scanlineProbe } from '../scene/scanline-probe'
import * as voiceFx from '../audio/voice-fx'
import { VolumePreview } from '../scene/volume-preview'
import { parseManifest, SHAPES, DEFAULT_SHAPE_VIEW, type Manifest, type Shape, type ShapeView } from '../../shared/manifest'
import { clampShapeView } from '../../shared/shape-view'
import { QUALITIES, QUALITY, type Quality } from '../../shared/quality'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

const state = {
  facing: 'user' as 'user' | 'environment',
  stream: undefined as MediaStream | undefined,
  recording: undefined as Recording | undefined,
  mode: 'flat' as 'flat' | 'volumetric',
  effectId: DEFAULT_EFFECT as EffectId,
  knobs: { ...NEUTRAL_KNOBS } as StudioKnobs,
  shape: 'silhouette' as Shape,
  shapeView: { ...DEFAULT_SHAPE_VIEW } as ShapeView,
  /** кадр: 0 — весь (по умолчанию), 1 — заполнение */
  frameZoom: 0,
  /** Черновики на сервере для текущей записи — по режиму. Готовый черновик и уходит при отправке */
  /** ключ — режим, у объёмного ещё и качество: каждый пересчёт помнится */
  drafts: {} as Record<string, Draft>,
  quality: 'standard' as Quality,
}
type Mode = 'flat' | 'volumetric'
interface Draft { mode: Mode; quality: Quality; blob: Blob; id?: string; status: 'uploading' | 'processing' | 'ready' | 'failed'; reason?: string; atlasUrl?: string; manifest?: Manifest }
let studio: Studio | undefined
// Настоящая сегментация на сервере → плоский результат — силуэт, а не круг. Превью тогда тоже с сервера.
const health = fetch('/api/v1/health').then((r) => r.json()).catch(() => ({})) as Promise<{ segmentation?: string; gpu?: boolean | string; qualities?: Quality[] }>
const serverSegments = health.then((h) => !!h.segmentation && h.segmentation !== 'box')
const draftKey = (mode: Mode, quality: Quality = state.quality, zoom = state.frameZoom) => `${mode === 'volumetric' ? `volumetric:${quality}` : 'flat'}:${zoom}`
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
  recordError.textContent = ''
  try {
    const stream = await ensureCamera()
    recorder.start(stream)
  } catch (e) {
    recordError.textContent = e instanceof NoAudioError ? e.message
      : (e as Error).name === 'NotAllowedError' ? 'Нужен доступ к камере и микрофону — разрешите его в настройках браузера.'
      : `Камера не открылась: ${(e as Error).message}`
    state.stream?.getTracks().forEach((t) => t.stop())
    state.stream = undefined
    return
  }
  circle.classList.add('recording')
  btnRecord.textContent = 'Стоп'
  $<HTMLButtonElement>('btn-flip').disabled = true
  document.body.dataset.state = 'recording'
}

async function stopRecording() {
  if (!recorder.recording) return
  const rec = await recorder.stop()
  circle.classList.remove('recording')
  btnRecord.textContent = 'Записать'
  $<HTMLButtonElement>('btn-flip').disabled = false
  if (rec.seconds < MIN_S) {
    recordError.textContent = `Слишком коротко — нужно хотя бы ${MIN_S} секунд`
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
  $('record-hint').textContent = `${fmt(rec.seconds)} записано`
  document.body.dataset.state = 'recorded'
}

btnRecord.onclick = () => (recorder.recording ? stopRecording() : startRecording())

$('btn-flip').onclick = async () => {
  state.facing = state.facing === 'user' ? 'environment' : 'user'
  state.stream?.getTracks().forEach((t) => t.stop())
  state.stream = undefined
  try { await ensureCamera() } catch (e) { recordError.textContent = (e as Error).message }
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
  $('record-hint').textContent = '5–30 секунд, со звуком'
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
  b.setAttribute('aria-label', p ? 'Продолжить' : 'Пауза')
}
$('btn-preview-pause').onclick = () => setPreviewPaused(!previewPaused)

$('btn-next').onclick = () => {
  if (!state.recording) return
  recorded.pause()
  show('studio')
  studio ??= setupStudio($('preview'), $('effects'), $('knobs'), (id, knobs) => { state.effectId = id; state.knobs = knobs; volume?.setEffect(currentEffect()) })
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
const SHAPE_LABELS: Record<Shape, string> = {
  silhouette: 'Силуэт', circle: 'Круг', square: 'Квадрат', heart: 'Сердце', star: 'Звезда', hexagon: 'Шестиугольник', diamond: 'Ромб',
}
function selectShape(shape: Shape) {
  state.shape = shape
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
  $('shape-zoom-label').textContent = `${state.shapeView.zoom.toFixed(1).replace('.', ',')}×`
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
  b.textContent = SHAPE_LABELS[s]
  b.setAttribute('role', 'radio')
  b.onclick = () => selectShape(s)
  $('shapes').append(b)
}
selectShape('silhouette')

// ---------------- качество объёма (эксперимент) ----------------
for (const q of QUALITIES) {
  const b = document.createElement('button')
  b.dataset.quality = q
  b.setAttribute('role', 'radio')
  b.innerHTML = `${QUALITY[q].label}<small>${QUALITY[q].hint}</small>`
  b.onclick = () => { if (state.quality !== q) { state.quality = q; renderQuality(); void showMode() } }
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
  $('quality-hint').textContent = !gpuOk
    ? 'Видеокарта сервера сейчас недоступна — доступно только обычное качество'
    : state.quality === 'standard' ? 'Выше качество — точнее рельеф и гуще сетка, но дольше пересчёт' : `Пересчёт на видеокарте сервера: ${QUALITY[state.quality].hint}`
}
void renderQuality()

// ---------------- черновик на сервере: прогресс и готовый результат в 3D ----------------
const DRAFT_TEXT: Record<Mode, { title: string; failed: string }> = {
  flat: { title: 'Вырезаем фигуру', failed: 'Не получилось вырезать фигуру' },
  volumetric: { title: 'Строим объём', failed: 'Не получилось построить объём' },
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
    else draftProgress(mode, 0.1, 'Обработка…')
    return
  }
  await buildDraft(rec, mode)
}

/** Готовый черновик в 3D — с текущими эффектом, размером и подъёмом из студии */
function showDraft(d: Draft) {
  const h = Number($<HTMLInputElement>('height').value)
  volume!.show({ ...d.manifest!, effect: currentEffect(), shape: d.mode === 'flat' ? state.shape : 'silhouette', geometry: { ...d.manifest!.geometry, world_height_m: h, lift_m: Number($<HTMLInputElement>('lift').value) } }, d.atlasUrl!)
}

function draftProgress(mode: Mode, p: number, text: string) {
  if (state.mode !== mode) return // прогресс другого режима не перекрывает текущий вид
  $('volume-progress').hidden = false
  $('vp-title').textContent = DRAFT_TEXT[mode].title
  $('volume-bar').style.width = `${Math.round(p * 100)}%`
  $('volume-text').textContent = text
}

function cancelDraft(id: string) {
  void fetch(`/api/v1/previews/${id}`, { method: 'DELETE' }).catch(() => {})
}

async function buildDraft(rec: Recording, mode: Mode) {
  const quality = mode === 'volumetric' ? state.quality : 'standard'
  const zoom = state.frameZoom
  const key = draftKey(mode, quality, zoom)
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
  if (current()) draftProgress(mode, 0.03, 'Загружаем запись…')
  try {
    const form = new FormData()
    form.append('video', rec.blob, `circle.${rec.mime.includes('mp4') ? 'mp4' : 'webm'}`)
    form.append('mode', mode)
    form.append('height_m', $<HTMLInputElement>('height').value)
    if (quality !== 'standard') form.append('quality', quality)
    form.append('frame_zoom', String(zoom))
    const res = await fetch('/api/v1/previews', { method: 'POST', body: form })
    const body = await res.json().catch(() => ({}))
    if (res.status !== 202) throw new Error(body.errors?.join('; ') || body.error || `ошибка ${res.status}`)
    draft.id = body.id
    draft.status = 'processing'
    for (;;) {
      if (stale()) return cancelDraft(draft.id!)
      const s = await (await fetch(`/api/v1/messages/${draft.id}/status`)).json()
      if (s.status === 'ready') break
      if (s.status === 'failed') throw new Error(s.reason || 'обработка не удалась')
      if (current()) draftProgress(mode, 0.1 + 0.85 * (s.progress ?? 0), s.status === 'queued' ? 'В очереди…' : `Обработка ${Math.round((s.progress ?? 0) * 100)}%`)
      await new Promise((r) => setTimeout(r, 700))
    }
    if (current()) draftProgress(mode, 0.97, 'Загружаем результат…')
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
    draft.reason = (e as Error).message
    if (current()) draftProgress(mode, 0, `${DRAFT_TEXT[mode].failed}: ${draft.reason}`)
  }
}

const height = $<HTMLInputElement>('height')
height.oninput = () => {
  $('height-label').textContent = `${Number(height.value).toFixed(2).replace('.', ',')} м`
  studio?.setHeight(Number(height.value))
  volume?.setHeight(Number(height.value))
}
// кадр: превью формы — сразу; черновики (объём, силуэт) — пересчёт, когда палец отпущен
const frameZoomEl = $<HTMLInputElement>('frame-zoom')
const frameLabel = (z: number) => (z <= 0.02 ? 'весь кадр' : z >= 0.98 ? 'ближе (обрезка краёв)' : `${Math.round(z * 100)}% к заполнению`)
frameZoomEl.oninput = () => {
  state.frameZoom = Number(frameZoomEl.value)
  $('frame-label').textContent = frameLabel(state.frameZoom)
  studio?.setFrameZoom(state.frameZoom)
}
frameZoomEl.onchange = () => { if (state.recording) void showMode() }

const lift = $<HTMLInputElement>('lift')
lift.oninput = () => {
  $('lift-label').textContent = `${Math.round(Number(lift.value) * 100)} см`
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
    form.append('video', rec.blob, `circle.${rec.mime.includes('mp4') ? 'mp4' : 'webm'}`)
  }
  form.append('mode', state.mode)
  form.append('effect_id', state.effectId)
  form.append('effect', JSON.stringify(applyKnobs(state.effectId, state.knobs)))
  form.append('lifetime', $<HTMLSelectElement>('lifetime').value)
  form.append('height_m', height.value)
  form.append('lift_m', lift.value)
  form.append('shape', state.mode === 'flat' ? state.shape : 'silhouette')
  if (state.mode === 'flat' && state.shape !== 'silhouette') {
    form.append('shape_x', String(state.shapeView.x))
    form.append('shape_y', String(state.shapeView.y))
    form.append('shape_zoom', String(state.shapeView.zoom))
  }
  show('sent')
  setProgress(0.02, 'Загрузка')
  try {
    const res = await fetch('/api/v1/messages', { method: 'POST', body: form })
    const body = await res.json().catch(() => ({}))
    if (res.status !== 202) throw new Error(body.errors?.join('; ') || body.error || `ошибка ${res.status}`)
    showLink(body.url, body.qr_url)
    await pollStatus(body.id)
  } catch (e) {
    $('sent-title').textContent = 'Не получилось'
    $('sent-error').textContent = (e as Error).message
  } finally {
    btn.disabled = false
  }
}

function setProgress(p: number, text: string) {
  $('progress-bar').style.width = `${Math.round(p * 100)}%`
  $('progress-text').textContent = text
}

function showLink(url: string, qrUrl: string) {
  $<HTMLInputElement>('link').value = url
  $('link-box').hidden = false
  $('link-hint').hidden = false
  const qr = $<HTMLImageElement>('qr')
  // через fetch, а не <img src>: картинке не добавить заголовок для ngrok
  void fetch(qrUrl).then((r) => r.blob()).then((b) => { qr.src = URL.createObjectURL(b) }).catch(() => { qr.src = qrUrl })
  qr.hidden = false
  if ('share' in navigator) $('btn-share').hidden = false
  $('sent-title').textContent = 'Ссылка готова'
}

async function pollStatus(id: string) {
  // 2 с, после минуты — замедление до 10 с (docs/08)
  const t0 = Date.now()
  let delay = 2000
  for (;;) {
    const res = await fetch(`/api/v1/messages/${id}/status`)
    const s = await res.json()
    if (s.status === 'ready') {
      setProgress(1, 'Сообщение готово')
      document.body.dataset.state = 'ready-sent'
      return
    }
    if (s.status === 'failed') throw new Error(s.reason || 'обработка не удалась')
    setProgress(0.1 + 0.9 * (s.progress ?? 0), s.status === 'queued' ? 'В очереди' : `Обработка ${Math.round((s.progress ?? 0) * 100)}%`)
    if (Date.now() - t0 > 60_000) delay = Math.min(10_000, delay * 1.5)
    await new Promise((r) => setTimeout(r, delay))
  }
}

$('btn-copy').onclick = async () => {
  const input = $<HTMLInputElement>('link')
  try { await navigator.clipboard.writeText(input.value); $('btn-copy').textContent = 'Скопировано' }
  catch { input.select(); document.execCommand('copy') }
}
$('btn-share').onclick = () => { void navigator.share?.({ title: 'Голо-сообщение', url: $<HTMLInputElement>('link').value }).catch(() => {}) }
$('btn-new').onclick = () => { location.href = '/' }

document.body.dataset.state = 'ready'
show('record')

// Проверка C2 (tests/e2e/studio.e2e.ts): полосы развёртки в мировых координатах
;((window as any).__holo ??= {}).scanlineProbe = scanlineProbe
;((window as any).__holo ??= {}).voiceFx = voiceFx // проверка ресинтеза голоса (tests/e2e/voice.e2e.ts)
