import { describe, it, expect } from 'vitest'
import { DEPTH_SCALE } from '../src/worker/models'

// Side relief (complaint 2026-10-09: "looks oddly stretched from the side"): at 0.2 m for a frame 0.24 m wide
// a close-up came out deeper than a human — the face a shelf, the torso falling back. Eyeballed: ≈0.08 m.
describe('relief by framing', () => {
  it('close-up — no deeper than 0.4 of the frame width (height 0.42 m → width 0.236 m)', () => {
    const width = 0.42 * 512 / 910
    for (const f of ['head', 'torso'] as const) expect(DEPTH_SCALE[f] / width).toBeLessThanOrEqual(0.4)
    expect(DEPTH_SCALE.full).toBeLessThanOrEqual(0.12)
  })
})
