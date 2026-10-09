import { describe, it, expect } from 'vitest'
import { DEPTH_SCALE } from '../src/worker/models'

// Рельеф сбоку (жалоба 2026-10-09: «сбоку странно вытянутые»): при 0,2 м на кадр шириной 0,24 м
// крупный план выходил глубже человеческого — лицо полкой, торс заваливается. Замер глазами: ≈0,08 м.
describe('рельеф по кадрированию', () => {
  it('крупный план — не глубже 0,4 ширины кадра (высота 0,42 м → ширина 0,236 м)', () => {
    const width = 0.42 * 512 / 910
    for (const f of ['head', 'torso'] as const) expect(DEPTH_SCALE[f] / width).toBeLessThanOrEqual(0.4)
    expect(DEPTH_SCALE.full).toBeLessThanOrEqual(0.12)
  })
})
