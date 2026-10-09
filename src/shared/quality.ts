// Качество объёма (эксперимент, 2026-10-09): крупнее модель глубины, чаще опорные кадры, плотнее сетка.
// Считается на GPU того, кто держит сервер; «обычное» — как было до появления выбора.
export const QUALITIES = ['standard', 'high', 'max'] as const
export type Quality = (typeof QUALITIES)[number]

export interface QualitySpec {
  /** примерное время пересчёта, мин (подпись — в словарях: quality.minutes) */
  minutes: number
  /** файл весов Sapiens-depth в models/weights */
  weights: string
  /** секунд модели на кадр (fp16, 1024×768) на RTX 3070 Laptop — замерено 2026-10-09; по нему выбирается шаг опорных кадров */
  frameS: number
  /** бюджет модели глубины: секунд на секунду ролика */
  budgetPerSec: number
  /** сетка сообщения в объёмном режиме */
  grid: [number, number]
  /** таймаут всего конвейера */
  timeoutMs: number
}

export const QUALITY: Record<Quality, QualitySpec> = {
  standard: { minutes: 1, weights: 'sapiens_0.3b_render_people_epoch_100_torchscript.pt2', frameS: 0.32, budgetPerSec: 2.5, grid: [128, 228], timeoutMs: 300_000 },
  high: { minutes: 1.5, weights: 'sapiens_0.6b_render_people_epoch_70_torchscript.pt2', frameS: 0.47, budgetPerSec: 6, grid: [192, 341], timeoutMs: 600_000 },
  max: { minutes: 2, weights: 'sapiens_1b_render_people_epoch_88_torchscript.pt2', frameS: 0.69, budgetPerSec: 10, grid: [256, 455], timeoutMs: 900_000 },
}

export const isQuality = (v: unknown): v is Quality => typeof v === 'string' && (QUALITIES as readonly string[]).includes(v)
