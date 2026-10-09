// Карточка ссылки для мессенджеров (Open Graph, 1200×630): силуэт человека из тайла ALPHA одного кадра,
// в цвете эффекта, со свечением и полосами развёртки. Только силуэт — без лица и подробностей: картинку
// сохраняют серверы мессенджеров. once — общая карточка без силуэта (одноразовое не должно оседать у них).
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { run } from '../worker/ffmpeg'
import { TILE_WIDTH, TILE_HEIGHT } from '../shared/manifest'

/** version — в имени кеша: сменили рисунок — карточки перерисуются */
export const CARD = { w: 1200, h: 630, version: 2 }
const SIL_H = 560
const SIL_W = 2 * Math.round((TILE_WIDTH * SIL_H) / TILE_HEIGHT / 2)
const BG = '0x07090d'
const hex = ([r, g, b]: number[]) => '0x' + [r, g, b].map((c) => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, '0')).join('')

/** Атомарно: несколько одновременных запросов не увидят полуготовый файл */
async function render(out: string, args: (tmp: string) => string[]) {
  if (existsSync(out)) return out
  mkdirSync(dirname(out), { recursive: true })
  const tmp = `${out}.${process.pid}.${Math.random().toString(36).slice(2)}.png`
  try {
    await run('ffmpeg', args(tmp), { signal: AbortSignal.timeout(20_000) })
    renameSync(tmp, out)
  } finally {
    rmSync(tmp, { force: true })
  }
  return out
}

const finish = (last: string) =>
  `${last}drawgrid=w=iw:h=4:t=1:c=black@0.35,format=rgb24`

/** Силуэт из кадра посередине ролика */
export function silhouetteCard(atlas: string, out: string, opts: { atSeconds: number; tint: number[]; tint2?: number[] }) {
  const t1 = hex(opts.tint), t2 = hex(opts.tint2 ?? opts.tint)
  const y = 18 // силуэт сверху, под ним — диск проектора и конус света
  const PW = 420, PH = 70, CW = SIL_W + 160, CH = SIL_H
  return render(out, (tmp) => [
    '-ss', opts.atSeconds.toFixed(2), '-i', atlas,
    '-f', 'lavfi', '-i', `color=c=${BG}:s=${CARD.w}x${CARD.h}`,
    '-f', 'lavfi', '-i', `color=c=${t1}:s=${SIL_W}x${SIL_H}`,
    '-f', 'lavfi', '-i', `color=c=${t2}:s=${SIL_W}x${SIL_H}`,
    '-f', 'lavfi', '-i', `color=c=${t1}:s=${PW}x${PH}`,
    '-f', 'lavfi', '-i', `color=c=black:s=${PW}x${PH}`,
    '-f', 'lavfi', '-i', `color=c=${t1}:s=${CW}x${CH}`,
    '-f', 'lavfi', '-i', `color=c=black:s=${CW}x${CH}`,
    '-filter_complex',
    // края кадра режут плечи крупного плана в прямоугольник — гасим силуэт к бокам и низу, он растворяется в свете проектора
    `[0:v]crop=${TILE_WIDTH}:${TILE_HEIGHT}:${TILE_WIDTH}:0,scale=${SIL_W}:${SIL_H},format=gray[raw];` +
    `[raw]geq=lum='lum(X,Y)*min(1,min(X,W-1-X)/(W*0.22))*min(1,(H-1-Y)/(H*0.3))',split=2[m1][m2];` +
    `[m2]gblur=sigma=22,lut=y='min(255,val*2)'[mg];` +
    `[3:v][mg]alphamerge,format=rgba[glow];[2:v][m1]alphamerge,format=rgba[sil];` +
    // диск проектора: светящийся эллипс
    `[5:v]format=gray,geq=lum='255*exp(-(pow((X-${PW / 2})/${PW / 2 - 20},2)+pow((Y-${PH / 2})/${PH / 2 - 8},2))*2.2)'[pm];[4:v][pm]alphamerge,format=rgba[disc];` +
    // конус света: от диска вверх, шире кверху, слабее к вершине
    `[7:v]format=gray,geq=lum='60*(Y/${CH})*exp(-pow((X-${CW / 2})/(${CW / 2}*(0.35+0.65*(1-Y/${CH}))),2)*3)'[cm];[6:v][cm]alphamerge,format=rgba[cone];` +
    `[1:v][cone]overlay=(W-w)/2:${y}[b0];[b0][glow]overlay=(W-w)/2:${y}[b1];[b1][sil]overlay=(W-w)/2:${y}[b2];` +
    `[b2][disc]overlay=(W-w)/2:${y + SIL_H - PH / 2},` + finish(''),
    '-frames:v', '1', tmp,
  ])
}

/** Общая карточка: светящийся диск проектора, без человека */
export function genericCard(storageRoot: string) {
  const out = join(storageRoot, 'cards', 'generic.png')
  const d = 420
  return render(out, (tmp) => [
    '-f', 'lavfi', '-i', `color=c=${BG}:s=${CARD.w}x${CARD.h}`,
    '-f', 'lavfi', '-i', `color=c=0x5ec8ff:s=${d}x${d}`,
    '-f', 'lavfi', '-i', `color=c=black:s=${d}x${d}`,
    '-filter_complex',
    `[2:v]format=gray,geq=lum='255*exp(-((X-${d / 2})*(X-${d / 2})+(Y-${d / 2})*(Y-${d / 2}))/(2*70*70))'[m];` +
    `[1:v][m]alphamerge,format=rgba[disc];[0:v][disc]overlay=(W-w)/2:(H-h)/2,` + finish(''),
    '-frames:v', '1', tmp,
  ])
}
