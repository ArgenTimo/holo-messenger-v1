// Шаги 2 и 3 конвейера — единственные, которые зависят от моделей (docs/05-processing.md).
// Оба спрятаны за интерфейсом; ночью доступны только заглушки box/flat.
//
// Отступление от сигнатуры в docs/05 (frames → Mask[]): провайдер работает с файлами, а не с
// кадрами в памяти. 15 с × 30 кадров × 512×910 в JS-массивах — лишняя копия, а настоящие
// модели всё равно будут внешним процессом, которому удобнее путь к файлу. См. журнал.

/** Источник серой маски того же размера, что тайл: видео покадрово или одна картинка на весь клип. */
export type MaskSource = { kind: 'video' | 'still'; path: string; /** доля кадра под силуэтом (если провайдер знает) */ coverage?: number }

export interface ClipInfo {
  path: string // нормализованный клип: 30 fps, TILE_WIDTH × TILE_HEIGHT
  width: number
  height: number
  duration: number
  workDir: string
  /** Доля выполненного шага 0..1 — для прогресса, который видит отправитель */
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
}

export type Framing = 'head' | 'torso' | 'full'

export interface DepthResult {
  depth: MaskSource
  near_m: number
  far_m: number
  /** Рельеф в метрах сцены на весь диапазон [0..1]. Зависит от кадрирования: голова крупно — рельеф больше */
  depth_scale?: number
  framing?: Framing
}

export interface SegmentationProvider {
  readonly name: string
  segment(clip: ClipInfo): Promise<MaskSource>
}

export interface DepthProvider {
  readonly name: string
  /** mask — результат сегментации того же клипа; модели глубины могут его игнорировать. */
  estimate(clip: ClipInfo, mask?: MaskSource): Promise<DepthResult>
}
