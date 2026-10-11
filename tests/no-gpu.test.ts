import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { processMessage } from '../src/worker/pipeline'
import { validateBundle } from '../src/worker/validate-bundle'
import { RvmSegmentation, SapiensDepth } from '../src/worker/models'
import { PRESETS } from '../src/shared/effects'

// CUDA disappeared (the driver updated without a reboot): the models on the CPU miss the timeout, and the message
// failed after 5 minutes. It must be built on the fallback path right away instead of hanging and failing.
describe('no GPU', () => {
  it('even the CPU is unavailable — the fallback circle right away, not a timeout', async () => {
    process.env.HOLO_PYTHON = resolve('tests/helpers/python-no-gpu.sh')
    process.env.NO_GPU_HARD = '1'
    try {
      mkdirSync('tests/.tmp', { recursive: true })
      const dir = mkdtempSync('tests/.tmp/nogpu-')
      copyFileSync('fixtures/short.webm', join(dir, 's.webm'))
      const t0 = performance.now()
      const m = await processMessage(
        { id: 'm_nogpu', sourcePath: join(dir, 's.webm'), outDir: join(dir, 'b'), mode: 'volumetric', effect: { id: 'clean', params: PRESETS.clean }, heightM: 0.42 },
        () => {}, { segmentation: new RvmSegmentation(), depth: new SapiensDepth() },
      )
      expect(await validateBundle(join(dir, 'b'))).toEqual([])
      expect(m.mode).toBe('volumetric')
      expect((performance.now() - t0) / 1000).toBeLessThan(30)
    } finally {
      delete process.env.HOLO_PYTHON
      delete process.env.NO_GPU_HARD
    }
  })
})
