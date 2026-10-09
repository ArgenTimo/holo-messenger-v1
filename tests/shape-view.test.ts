import { describe, it, expect } from 'vitest'
import { clampShapeView } from '../src/shared/shape-view'

describe('подгонка видео в форме', () => {
  it('без увеличения круг почти во всю ширину: по горизонтали двигать некуда, по вертикали — есть куда', () => {
    const v = clampShapeView('circle', { x: 0.4, y: 0.4, zoom: 1 })
    expect(v.x).toBeCloseTo(0.02, 3)
    expect(v.y).toBeGreaterThan(0.2)
    expect(v.y).toBeLessThan(0.4)
  })
  it('с увеличением места для сдвига больше', () => {
    expect(clampShapeView('circle', { x: 0.4, y: 0, zoom: 2 }).x).toBeCloseTo(0.26, 2)
  })
  it('у силуэта подгонки нет', () => {
    expect(clampShapeView('silhouette', { x: 0.3, y: 0.3, zoom: 2 })).toEqual({ x: 0, y: 0, zoom: 1 })
  })
  it('масштаб в пределах 1–3', () => {
    expect(clampShapeView('square', { x: 0, y: 0, zoom: 9 }).zoom).toBe(3)
    expect(clampShapeView('square', { x: 0, y: 0, zoom: 0.2 }).zoom).toBe(1)
  })
})
