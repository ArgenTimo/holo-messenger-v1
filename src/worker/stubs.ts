import { join } from 'node:path'
import { run } from './ffmpeg'
import { BOX_OVAL } from '../shared/manifest'
import type { ClipInfo, DepthProvider, MaskSource, SegmentationProvider } from './providers'

/** An explicit stub: an oval in the middle of the frame, one image for the whole clip. Soft edge, ~4 px. */
export class BoxSegmentation implements SegmentationProvider {
  readonly name = 'box'
  async segment(clip: ClipInfo): Promise<MaskSource> {
    const path = join(clip.workDir, 'mask.png')
    const { cx, cy, rx, ry } = BOX_OVAL
    const W = clip.width, H = clip.height
    // r: the point's "radius" as a fraction of the oval; 1 is the boundary. Transition 1−e..1+e.
    const r = `sqrt(pow((X-${cx * W})/${rx * W},2)+pow((Y-${cy * H})/${ry * H},2))`
    const e = 4 / (rx * W)
    await run('ffmpeg', ['-f', 'lavfi', '-i', `color=black:s=${W}x${H},format=gray`, '-frames:v', '1',
      '-vf', `geq=lum='255*clip((1+${e}-${r})/(2*${e}),0,1)'`, path])
    return { kind: 'still', path }
  }
}

/** Constant depth. Volumetric mode degenerates to flat (docs/05). */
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
 * Volume without models: depth is inflated from the mask. A blurred mask gives a dome: the silhouette center
 * is closer to the viewer, the edge at zero offset, the background neutral (128). Works both for an image
 * and for a per-frame mask (real segmentation in S5); these are plain ffmpeg filters.
 * This is not depth recovery, just a presentable shape. Real depth: VideoDepthAnythingSmall (S5).
 */
export class InflateDepth implements DepthProvider {
  readonly name = 'inflate'
  /**
   * sigmaFrac: blur as a fraction of frame width; large for the stub circle (a dome), small for a person's
   * silhouette, otherwise thin arms and legs blur below the threshold and come out flat.
   * depthScale: relief in the manifest (default value when absent).
   */
  constructor(private opts: { sigmaFrac?: number; depthScale?: number } = {}) {}
  async estimate(clip: ClipInfo, mask?: MaskSource) {
    if (!mask) throw new Error('InflateDepth: a mask is required')
    const still = mask.kind === 'still'
    const path = join(clip.workDir, still ? 'depth.png' : 'depth.mkv')
    const sigma = Math.max(2, Math.round(clip.width * (this.opts.sigmaFrac ?? 0.16)))
    // B is the blurred mask: 1 deep inside the silhouette, 0.5 at the edge. Dome: s = (2B-1)^0.6, depth = 0.5 − 0.33·s.
    // 0.33 so that at depth_scale 0.35 the dome protrudes about one circle radius, not twice that
    const expr = `if(gt(A,127),128-84*pow(clip((B/255-0.5)*2,0,1),0.6),128)`
    await run('ffmpeg', [
      '-i', mask.path,
      // black margins before blurring: otherwise gblur mirrors the frame at the border, and a circle almost touching
      // the edges "continues" past them, flattening the dome
      '-filter_complex', `[0:v]format=gray,split[a][b];[b]pad=iw+${6 * sigma}:ih+${6 * sigma}:${3 * sigma}:${3 * sigma}:black,gblur=sigma=${sigma},crop=${clip.width}:${clip.height}:${3 * sigma}:${3 * sigma}[bb];[a][bb]blend=all_expr='${expr}',format=gray`,
      ...(still ? ['-frames:v', '1'] : ['-c:v', 'ffv1']), path,
    ])
    return { depth: { kind: mask.kind, path } as MaskSource, near_m: 0.45, far_m: 1.3, ...(this.opts.depthScale ? { depth_scale: this.opts.depthScale } : {}) }
  }
}
