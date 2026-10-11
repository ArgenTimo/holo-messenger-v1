import { describe, it, expect } from 'vitest'
import { depthToMeters, CONTACT } from '../src/client/scene/contact'

// ARCore depth map (WebXR Depth Sensing, cpu-optimized): 16-bit values × rawValueToMeters, 0 — unknown.
describe('phone depth map → meters', () => {
  it('luminance-alpha: uint16 × rawValueToMeters, zeros stay zeros', () => {
    const raw = new Uint16Array([0, 500, 1234, 65535])
    const m = depthToMeters(raw.buffer, 2, 2, 0.001, 'luminance-alpha')
    expect(Array.from(m).map((v) => +v.toFixed(4))).toEqual([0, 0.5, 1.234, 65.535])
  })
  it('float32 — as is × scale; the buffer is reused if the size is the same', () => {
    const raw = new Float32Array([0.25, 0, 1.5, 2])
    const out = new Float32Array(4)
    const m = depthToMeters(raw.buffer, 2, 2, 1, 'float32', out)
    expect(m).toBe(out)
    expect(Array.from(m)).toEqual([0.25, 0, 1.5, 2])
  })
  it('~1 cm clear gap and a 1–2 cm glitch band — as requested', () => {
    expect(CONTACT.clear).toBeCloseTo(0.01, 6)
    expect(CONTACT.band).toBeGreaterThanOrEqual(0.01)
    expect(CONTACT.band).toBeLessThanOrEqual(0.02)
  })
})
