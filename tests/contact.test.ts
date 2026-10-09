import { describe, it, expect } from 'vitest'
import { depthToMeters, CONTACT } from '../src/client/scene/contact'

// Карта глубины ARCore (WebXR Depth Sensing, cpu-optimized): 16-битные значения × rawValueToMeters, 0 — неизвестно.
describe('карта глубины телефона → метры', () => {
  it('luminance-alpha: uint16 × rawValueToMeters, нули остаются нулями', () => {
    const raw = new Uint16Array([0, 500, 1234, 65535])
    const m = depthToMeters(raw.buffer, 2, 2, 0.001, 'luminance-alpha')
    expect(Array.from(m).map((v) => +v.toFixed(4))).toEqual([0, 0.5, 1.234, 65.535])
  })
  it('float32 — как есть × масштаб; буфер переиспользуется, если размер тот же', () => {
    const raw = new Float32Array([0.25, 0, 1.5, 2])
    const out = new Float32Array(4)
    const m = depthToMeters(raw.buffer, 2, 2, 1, 'float32', out)
    expect(m).toBe(out)
    expect(Array.from(m)).toEqual([0.25, 0, 1.5, 2])
  })
  it('зазор ~1 см и полоса глитча 1–2 см — как просили', () => {
    expect(CONTACT.clear).toBeCloseTo(0.01, 6)
    expect(CONTACT.band).toBeGreaterThanOrEqual(0.01)
    expect(CONTACT.band).toBeLessThanOrEqual(0.02)
  })
})
