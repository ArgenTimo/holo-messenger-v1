import { CircleRecorder, MIN_S, MAX_S, openCamera, NoAudioError, type Recording } from './recorder'
import { DEFAULT_EFFECT, NEUTRAL_KNOBS, applyKnobs, type EffectId, type StudioKnobs } from '../../shared/effects'
import { setupStudio, type Studio } from './studio'
import { scanlineProbe } from '../scene/scanline-probe'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

const state = {
  facing: 'user' as 'user' | 'environment',
  stream: undefined as MediaStream | undefined,
  recording: undefined as Recording | undefined,
  mode: 'flat' as 'flat' | 'volumetric',
  effectId: DEFAULT_EFFECT as EffectId,
  knobs: { ...NEUTRAL_KNOBS } as StudioKnobs,
}
let studio: Studio | undefined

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
  live.hidden = false
  $('record-controls').hidden = false
  $('recorded-controls').hidden = true
  $('timer').textContent = '0:00'
  ring.style.strokeDashoffset = '1'
  $('record-hint').textContent = '5–30 секунд, со звуком'
  document.body.dataset.state = 'ready'
}

$('btn-next').onclick = () => {
  if (!state.recording) return
  recorded.pause()
  show('studio')
  studio ??= setupStudio($('preview'), $('effects'), $('knobs'), (id, knobs) => { state.effectId = id; state.knobs = knobs })
  studio.setSource(state.recording.blob, state.facing === 'user')
  studio.setHeight(Number($<HTMLInputElement>('height').value))
}

// ---------------- режим, эффект, отправка ----------------
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
  b.onclick = () => {
    state.mode = b.dataset.mode as 'flat' | 'volumetric'
    for (const o of document.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
      o.classList.toggle('selected', o === b)
      o.setAttribute('aria-checked', String(o === b))
    }
    $('preview-note').hidden = state.mode === 'flat'
  }
}
$('preview-note').hidden = true

const height = $<HTMLInputElement>('height')
height.oninput = () => {
  $('height-label').textContent = `${Number(height.value).toFixed(2).replace('.', ',')} м`
  studio?.setHeight(Number(height.value))
}

$('btn-back').onclick = () => { studio?.pause(); show('record'); void recorded.play().catch(() => {}) }
$('btn-back').addEventListener('click', () => { (window as any).__holo && ((window as any).__holo.studioReady = false) })

$('btn-send').onclick = async () => {
  const rec = state.recording
  if (!rec) return
  studio?.pause()
  const btn = $<HTMLButtonElement>('btn-send')
  btn.disabled = true
  $('send-error').textContent = ''
  const form = new FormData()
  const ext = rec.mime.includes('mp4') ? 'mp4' : 'webm'
  form.append('video', rec.blob, `circle.${ext}`)
  form.append('mode', state.mode)
  form.append('effect_id', state.effectId)
  form.append('effect', JSON.stringify(applyKnobs(state.effectId, state.knobs)))
  form.append('lifetime', $<HTMLSelectElement>('lifetime').value)
  form.append('height_m', height.value)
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
  qr.src = qrUrl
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
