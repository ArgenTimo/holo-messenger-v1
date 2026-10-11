// Link card for messengers (Open Graph, 1200×630): the person's silhouette from the ALPHA tile of one frame,
// in the effect colour, with glow and scanlines. Only the silhouette — no face or details: the image
// is stored by messenger servers. once — a generic card without a silhouette (a one-time message must not linger there).
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { run } from '../worker/ffmpeg'
import { TILE_WIDTH, TILE_HEIGHT } from '../shared/manifest'

/** version is part of the cache name: change the drawing and cards are redrawn */
export const CARD = { w: 1200, h: 630, version: 3 }
const SIL_H = 560
const SIL_W = 2 * Math.round((TILE_WIDTH * SIL_H) / TILE_HEIGHT / 2)
const BG = '0x07090d'
const hex = ([r, g, b]: number[]) => '0x' + [r, g, b].map((c) => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, '0')).join('')

/** Atomic: concurrent requests never see a half-written file */
async function render(out: string, args: (tmp: string) => string[]) {
  if (existsSync(out)) return out
  mkdirSync(dirname(out), { recursive: true })
  const tmp = `${out}.${process.pid}.${Math.random().toString(36).slice(2)}.png`
  try {
    await run('ffmpeg', args(tmp), { signal: AbortSignal.timeout(20_000) })
    renameSync(tmp, out)
  } finally {
    rmSync(tmp, { force: true })
    // the label texts (textFile) live next to the temporary picture
    for (const f of readdirSync(dirname(out))) if (f.startsWith(`${basename(tmp)}.t`)) rmSync(join(dirname(out), f), { force: true })
  }
  return out
}

const finish = (last: string) =>
  `${last}drawgrid=w=iw:h=4:t=1:c=black@0.35,format=rgb24`

// The "this is a video, tap it" mark: a round ▶ badge to the right of the figure (inside the square crop of small
// previews), the duration under it and the sender's name. Text is drawn by ffmpeg with DejaVu: only scripts it can
// draw without shaping (Latin, Cyrillic, Greek) — other names stay in og:title, which the messenger renders itself.
const FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
const BX = 860, BY = 262, BR = 64
const SAFE_NAME = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}0-9 .'_-]+$/u

export interface CardLabel { name?: string; seconds: number }

function badgeInputs(): string[] {
  const d = BR * 2
  return ['-f', 'lavfi', '-i', `color=c=black:s=${d}x${d}`, '-f', 'lavfi', '-i', `color=c=white:s=${d}x${d}`]
}
/** Filter chain from [in] to [out]: the badge (inputs i, i+1) and the text (textfiles next to the output) */
function badgeFilter(i: number, label: CardLabel | undefined, textFiles: (s: string) => string): string {
  const r = BR
  let f = `[${i}:v]format=gray,geq=lum='128*lte(hypot(X-${r},Y-${r}),${r - 2})'[bdm];[${i}:v][bdm]alphamerge,format=rgba[bd];` +
    `[${i + 1}:v]format=gray,geq=lum='255*max(between(hypot(X-${r},Y-${r}),${r - 7},${r - 2}),gte(X,${r - 14})*lte(X,${r + 28})*lte(abs(Y-${r}),(${r + 28}-X)*0.62))'[bwm];` +
    `[${i + 1}:v][bwm]alphamerge,format=rgba[bw];` +
    `[in][bd]overlay=${BX - r}:${BY - r}[c1];[c1][bw]overlay=${BX - r}:${BY - r}`
  if (label && existsSync(FONT)) {
    const dur = `${Math.floor(label.seconds / 60)}:${String(Math.round(label.seconds % 60)).padStart(2, '0')}`
    const text = (y: number, size: number, file: string) =>
      `,drawtext=fontfile=${FONT}:textfile='${file}':expansion=none:fontsize=${size}:fontcolor=white:x=${BX}-tw/2:y=${y}:shadowcolor=black@0.7:shadowx=2:shadowy=2`
    f += text(BY + r + 22, 40, textFiles(dur))
    const name = label.name?.trim()
    if (name && SAFE_NAME.test(name)) f += text(BY + r + 76, 34, textFiles(name.length > 12 ? `${name.slice(0, 11)}…` : name))
  }
  return f + '[out]'
}

/** Silhouette from a frame in the middle of the clip */
export function silhouetteCard(atlas: string, out: string, opts: { atSeconds: number; tint: number[]; tint2?: number[]; label?: CardLabel }) {
  const t1 = hex(opts.tint), t2 = hex(opts.tint2 ?? opts.tint)
  const y = 18 // silhouette at the top, the projector disc and light cone below it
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
    ...badgeInputs(),
    '-filter_complex',
    // frame edges cut close-up shoulders into a rectangle — fade the silhouette towards the sides and bottom so it dissolves into the projector light
    `[0:v]crop=${TILE_WIDTH}:${TILE_HEIGHT}:${TILE_WIDTH}:0,scale=${SIL_W}:${SIL_H},format=gray[raw];` +
    `[raw]geq=lum='lum(X,Y)*min(1,min(X,W-1-X)/(W*0.22))*min(1,(H-1-Y)/(H*0.3))',split=2[m1][m2];` +
    `[m2]gblur=sigma=22,lut=y='min(255,val*2)'[mg];` +
    `[3:v][mg]alphamerge,format=rgba[glow];[2:v][m1]alphamerge,format=rgba[sil];` +
    // projector disc: a glowing ellipse
    `[5:v]format=gray,geq=lum='255*exp(-(pow((X-${PW / 2})/${PW / 2 - 20},2)+pow((Y-${PH / 2})/${PH / 2 - 8},2))*2.2)'[pm];[4:v][pm]alphamerge,format=rgba[disc];` +
    // light cone: up from the disc, wider towards the top, fainter towards the apex
    `[7:v]format=gray,geq=lum='60*(Y/${CH})*exp(-pow((X-${CW / 2})/(${CW / 2}*(0.35+0.65*(1-Y/${CH}))),2)*3)'[cm];[6:v][cm]alphamerge,format=rgba[cone];` +
    `[1:v][cone]overlay=(W-w)/2:${y}[b0];[b0][glow]overlay=(W-w)/2:${y}[b1];[b1][sil]overlay=(W-w)/2:${y}[b2];` +
    `[b2][disc]overlay=(W-w)/2:${y + SIL_H - PH / 2}[in];` + badgeFilter(8, opts.label, (s) => textFile(tmp, s)) + ';[out]' + finish(''),
    '-frames:v', '1', tmp,
  ])
}

/** Text for drawtext goes through a file: the name is someone else's text, ffmpeg must not parse it (expansion=none too) */
let textN = 0
function textFile(tmp: string, s: string): string {
  const f = `${tmp}.t${textN++}.txt`
  writeFileSync(f, s)
  return f
}

/** Generic card: a glowing projector disc, no person */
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
