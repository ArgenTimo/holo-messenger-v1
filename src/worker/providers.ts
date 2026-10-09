// Шаги 2 и 3 конвейера — единственные, которые зависят от моделей (docs/05-processing.md).
// Оба спрятаны за интерфейсом; ночью доступны только заглушки box/flat.
//
// Отступление от сигнатуры в docs/05 (frames → Mask[]): провайдер работает с файлами, а не с
// кадрами в памяти. 15 с × 30 кадров × 512×910 в JS-массивах — лишняя копия, а настоящие
// модели всё равно будут внешним процессом, которому удобнее путь к файлу. См. журнал.

/** Источник серой маски того же размера, что тайл: видео покадрово или одна картинка на весь клип. */
export type MaskSource = { kind: 'video' | 'still'; path: string }

export interface ClipInfo {
  path: string // нормализованный клип: 30 fps, TILE_WIDTH × TILE_HEIGHT
  width: number
  height: number
  duration: number
  workDir: string
}

export interface SegmentationProvider {
  readonly name: string
  segment(clip: ClipInfo): Promise<MaskSource>
}

export interface DepthProvider {
  readonly name: string
  estimate(clip: ClipInfo): Promise<{ depth: MaskSource; near_m: number; far_m: number }>
}
