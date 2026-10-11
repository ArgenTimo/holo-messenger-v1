import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

// What to cut out (2026-10-10): head / waist up — by the face (YuNet), without a face — by the silhouette neck; object — GrabCut, no weights.
const PY = 'models/.venv/bin/python'
describe.skipIf(!existsSync(PY))('what to cut out (holo_models: head_geometry, region, segment_object)', () => {
  const run = (code: string) => JSON.parse(execFileSync(PY, ['-c', `import sys, json, numpy as np, cv2; sys.path.insert(0, 'models'); import holo_models as H\n${code}`], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim().split('\n').pop()!)

  // a person silhouette: an ellipse head, a neck, shoulders wider than the head, arms raised to neck level
  const PERSON = `
def person(arms=False):
    m = np.zeros((910, 512), np.uint8)
    cv2.ellipse(m, (256, 260), (45, 58), 0, 0, 360, 1, -1)          # head: top ~202, bottom ~318
    cv2.rectangle(m, (236, 310), (276, 345), 1, -1)                  # neck
    cv2.rectangle(m, (170, 340), (342, 700), 1, -1)                  # shoulders and torso
    if arms: cv2.rectangle(m, (60, 330), (452, 350), 1, -1)          # arms out at shoulder level
    return m.astype(bool)
`
  it('the neck is found between head and shoulders — also with raised arms', () => {
    const [plain, arms] = run(`${PERSON}
print(json.dumps([list(map(float, H.head_geometry(person())[:3])), list(map(float, H.head_geometry(person(True))[:3]))]))`)
    for (const [cx, top, neck] of [plain, arms]) {
      expect(cx).toBeCloseTo(256, -1)
      expect(top).toBeCloseTo(202, -1)
      expect(neck).toBeGreaterThan(300)
      expect(neck).toBeLessThan(345)
    }
  }, 60000)

  it('close-up (no shoulders) — no neck found, nothing to cut', () => {
    const g = run(`m = np.zeros((910, 512), bool); m[100:910, 60:450] = True
print(json.dumps(H.head_geometry(m)[2]))`)
    expect(g).toBeNull()
  }, 60000)

  it('head and waist-up on a real clip: head is a small part of the person at the top, waist-up in between', () => {
    if (!existsSync('fixtures/person.mp4') || !existsSync('models/weights/face_detection_yunet_2023mar.onnx')) return
    const r = run(`
import subprocess, tempfile, os
d = tempfile.mkdtemp()
clip = os.path.join(d, 'c.mp4')
subprocess.check_call(['ffmpeg', '-v', 'error', '-y', '-t', '2', '-i', 'fixtures/person.mp4', '-vf', 'fps=30,scale=512:910:force_original_aspect_ratio=decrease,pad=512:910:(ow-iw)/2:(oh-ih)/2', '-an', clip])
os.environ['HOLO_ALLOW_CPU'] = '1'
H.segment(clip, os.path.join(d, 'm.mkv'))
out = {}
for s in ('head', 'torso'):
    H.region(clip, os.path.join(d, 'm.mkv'), os.path.join(d, s + '.mkv'), s)
    out[s] = json.load(open(os.path.join(d, s + '.mkv.json')))
out['full'] = json.load(open(os.path.join(d, 'm.mkv.json')))['coverage_mean']
print(json.dumps(out))`)
    expect(r.head.by, 'anchored on the face (YuNet)').toBe('face')
    expect(r.head.face_frames).toBeGreaterThan(20)
    expect(r.head.coverage_mean).toBeLessThan(r.torso.coverage_mean)
    expect(r.torso.coverage_mean).toBeLessThan(r.full)
    expect(r.head.coverage_mean / r.full).toBeLessThan(0.2)
  }, 300000)

  it('an object in the centre on a busy background is cut out precisely (IoU > 0.9)', () => {
    const iou = run(`
import subprocess, tempfile, os
d = tempfile.mkdtemp(); clip = os.path.join(d, 'o.mp4')
w, h, n = 512, 910, 45
p = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}', '-r', '30', '-i', '-', '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', clip], stdin=subprocess.PIPE)
rng = np.random.default_rng(1)
bg = cv2.resize(rng.integers(90, 160, (h // 8, w // 8, 3)).astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST)
truth = []
for i in range(n):
    f = bg.copy(); m = np.zeros((h, w), np.uint8); c = (int(w / 2 + 60 * np.sin(i / 15)), int(h / 2))
    cv2.ellipse(f, c, (110, 150), 0, 0, 360, (200, 40, 40), -1); cv2.ellipse(m, c, (110, 150), 0, 0, 360, 1, -1)
    truth.append(m > 0); p.stdin.write(f.tobytes())
p.stdin.close(); p.wait()
H.segment_object(clip, os.path.join(d, 'm.mkv'))
ms = [x > 127 for x in H.read_frames(os.path.join(d, 'm.mkv'), w, h, gray=True)]
print(json.dumps(min(float((a & b).sum() / (a | b).sum()) for a, b in zip(ms, truth))))`)
    expect(iou).toBeGreaterThan(0.9)
  }, 300000)
})
