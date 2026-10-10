import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

// «Ультра»: модель видит не весь кадр 9:16 с полями, а рамку по человеку — одну на весь ролик, 3:4 модели
const PY = 'models/.venv/bin/python'
describe.skipIf(!existsSync(PY))('рамка по человеку (holo_models.person_box)', () => {
  const run = (code: string) => JSON.parse(execFileSync(PY, ['-c', `import sys, json, numpy as np; sys.path.insert(0, 'models'); import holo_models as H\n${code}`], { encoding: 'utf8' }).trim().split('\n').pop()!)

  it('охватывает человека во всех кадрах, с полями, ровно 3:4', () => {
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
    // крупно: рамка заметно меньше кадра — модели достаётся больше пикселей на человека
    expect((y1 - y0) / 910).toBeLessThan(0.6)
  }, 60000)

  it('нет человека — нет рамки (тогда как раньше, весь кадр)', () => {
    expect(run(`print(json.dumps(H.person_box([np.zeros((910, 512), bool)], 512, 910, 0.75)))`)).toBeNull()
  }, 60000)
})
