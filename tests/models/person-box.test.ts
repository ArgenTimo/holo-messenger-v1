import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

// "Ultra": the model sees not the whole 9:16 frame with padding but a box around the person — one per clip, the model's 3:4
const PY = 'models/.venv/bin/python'
describe.skipIf(!existsSync(PY))('person box (holo_models.person_box)', () => {
  const run = (code: string) => JSON.parse(execFileSync(PY, ['-c', `import sys, json, numpy as np; sys.path.insert(0, 'models'); import holo_models as H\n${code}`], { encoding: 'utf8' }).trim().split('\n').pop()!)

  it('covers the person in all frames, with margins, exactly 3:4', () => {
    const r = run(`
w, h = 512, 910
a = np.zeros((h, w), bool); a[300:600, 200:320] = True
b = np.zeros((h, w), bool); b[320:640, 230:350] = True
x0, y0, x1, y1 = H.person_box([a, b], w, h, 0.75)
print(json.dumps([x0, y0, x1, y1]))`)
    const [x0, y0, x1, y1] = r
    expect(x0).toBeLessThan(200); expect(x1).toBeGreaterThan(350)
    expect(y0).toBeLessThan(300); expect(y1).toBeGreaterThan(640)
    expect((x1 - x0) / (y1 - y0)).toBeCloseTo(0.75, 2)
    // close up: the box is much smaller than the frame — the model gets more pixels on the person
    expect((y1 - y0) / 910).toBeLessThan(0.6)
  }, 60000)

  it('no person — no box (then as before, the whole frame)', () => {
    expect(run(`print(json.dumps(H.person_box([np.zeros((910, 512), bool)], 512, 910, 0.75)))`)).toBeNull()
  }, 60000)
})
