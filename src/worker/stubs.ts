import { join } from 'node:path'
import { run } from './ffmpeg'
import { BOX_OVAL } from '../shared/manifest'
import type { ClipInfo, DepthProvider, MaskSource, SegmentationProvider } from './providers'

/** Явная заглушка: овал по центру кадра, одна картинка на весь клип. Край мягкий, ~4 px. */
export class BoxSegmentation implements SegmentationProvider {
  readonly name = 'box'
  async segment(clip: ClipInfo): Promise<MaskSource> {
    const path = join(clip.workDir, 'mask.png')
    const { cx, cy, rx, ry } = BOX_OVAL
    const W = clip.width, H = clip.height
    // r — «радиус» точки в долях овала; 1 — граница. Переход 1−e..1+e.
    const r = `sqrt(pow((X-${cx * W})/${rx * W},2)+pow((Y-${cy * H})/${ry * H},2))`
    const e = 4 / (rx * W)
    await run('ffmpeg', ['-f', 'lavfi', '-i', `color=black:s=${W}x${H},format=gray`, '-frames:v', '1',
      '-vf', `geq=lum='255*clip((1+${e}-${r})/(2*${e}),0,1)'`, path])
    return { kind: 'still', path }
  }
}

/** Константная глубина. Объёмный режим вырождается в плоский (docs/05). */
export class FlatDepth implements DepthProvider {
  readonly name = 'flat'
  static readonly LEVEL = 128
  async estimate(clip: ClipInfo) {
    const path = join(clip.workDir, 'depth.png')
    const v = FlatDepth.LEVEL
    await run('ffmpeg', ['-f', 'lavfi', '-i', `color=c=0x${v.toString(16).repeat(3)}:s=${clip.width}x${clip.height},format=gray`, '-frames:v', '1', path])
    return { depth: { kind: 'still', path } as MaskSource, near_m: 0.45, far_m: 1.3 }
  }
}

/**
 * Объём без моделей: глубина «надувается» из маски. Размытая маска даёт купол — середина силуэта
 * ближе к зрителю, край на нулевом смещении, фон нейтральный (128). Работает и для картинки,
 * и для покадровой маски (настоящая сегментация в S5) — это обычные фильтры ffmpeg.
 * Это не восстановление глубины, а форма для подачи. Настоящая глубина — VideoDepthAnythingSmall (S5).
 */
export class InflateDepth implements DepthProvider {
  readonly name = 'inflate'
  /**
   * sigmaFrac — размытие в долях ширины кадра: для круга заглушки крупное (купол), для силуэта человека —
   * мелкое, иначе тонкие руки и ноги размываются ниже порога и выходят плоскими.
   * depthScale — рельеф в манифесте (без него — значение по умолчанию).
   */
  constructor(private opts: { sigmaFrac?: number; depthScale?: number } = {}) {}
  async estimate(clip: ClipInfo, mask?: MaskSource) {
    if (!mask) throw new Error('InflateDepth: нужна маска')
    const still = mask.kind === 'still'
    const path = join(clip.workDir, still ? 'depth.png' : 'depth.mkv')
    const sigma = Math.max(2, Math.round(clip.width * (this.opts.sigmaFrac ?? 0.16)))
    // B — размытая маска: 1 в глубине силуэта, 0.5 на краю. Купол: s = (2B-1)^0.6, глубина = 0.5 − 0.33·s.
    // 0.33 — чтобы при depth_scale 0.35 купол выступал примерно на радиус круга, а не вдвое больше
    const expr = `if(gt(A,127),128-84*pow(clip((B/255-0.5)*2,0,1),0.6),128)`
    await run('ffmpeg', [
      '-i', mask.path,
      // чёрные поля перед размытием: иначе gblur отражает кадр у границы, и круг, почти касающийся
      // краёв, «продолжается» за ними — купол становится плоским
      '-filter_complex', `[0:v]format=gray,split[a][b];[b]pad=iw+${6 * sigma}:ih+${6 * sigma}:${3 * sigma}:${3 * sigma}:black,gblur=sigma=${sigma},crop=${clip.width}:${clip.height}:${3 * sigma}:${3 * sigma}[bb];[a][bb]blend=all_expr='${expr}',format=gray`,
      ...(still ? ['-frames:v', '1'] : ['-c:v', 'ffv1']), path,
    ])
    return { depth: { kind: mask.kind, path } as MaskSource, near_m: 0.45, far_m: 1.3, ...(this.opts.depthScale ? { depth_scale: this.opts.depthScale } : {}) }
  }
}
