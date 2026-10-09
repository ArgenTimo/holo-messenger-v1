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
