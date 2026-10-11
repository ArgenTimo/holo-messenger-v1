// API for external workers (docs/mobile/07-scaling.md). A worker is the same pipeline (src/worker/pipeline.ts) on another
// machine: a rented GPU, a second computer, a server with a new model. It comes for jobs itself:
//   claim → source → progress (heartbeat) … → bundle (finished atlas and manifest) | fail
// Access is by worker token (HOLO_WORKER_TOKENS). The result is validated like any bundle (validateBundle).
import express from 'express'
import multer from 'multer'
import { mkdirSync, mkdtempSync, renameSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import type { Queue } from './queue'
import type { Store, MessageRecord } from './store'
import { isQuality, QUALITY, type Quality } from '../shared/quality'
import { parseManifest, type Manifest } from '../shared/manifest'
import { validateBundle } from '../worker/validate-bundle'
import { ID_RE } from './tokens'
import { bearer } from './api-v2'

/**
 * Manifest from the worker → the same manifest, but only the format's fields (docs/03) and checked against the job.
 * Fields the sender chooses (effect, height, shape, name, once) are set by the server from the record when serving anyway.
 * Returns the rejection reason or undefined.
 */
function rebuildManifest(path: string, rec: MessageRecord): string | undefined {
  let m: Manifest
  try { m = parseManifest(JSON.parse(readFileSync(path, 'utf8'))) } catch (e) { return (e as Error).message }
  if (m.id !== rec.id) return 'id'
  if (m.mode !== rec.mode) return 'mode'
  const grid = QUALITY[rec.quality ?? 'standard'].grid
  if (rec.mode === 'volumetric' && (m.geometry.grid_w !== grid[0] || m.geometry.grid_h !== grid[1])) return 'geometry.grid'
  const g = m.geometry
  const clean = {
    version: m.version, id: m.id, mode: m.mode, duration_ms: m.duration_ms,
    atlas: { url: m.atlas.url, tile_width: m.atlas.tile_width, tile_height: m.atlas.tile_height, layout: m.atlas.layout, fps: m.atlas.fps },
    geometry: { grid_w: g.grid_w, grid_h: g.grid_h, near_m: g.near_m, far_m: g.far_m, world_height_m: g.world_height_m, depth_scale: g.depth_scale },
    effect: rec.effect,
    projector: { style: m.projector.style, radius_m: m.projector.radius_m, spin_rpm: m.projector.spin_rpm, cone_opacity: m.projector.cone_opacity },
    audio: { ref_distance_m: m.audio.ref_distance_m, rolloff: m.audio.rolloff, max_distance_m: m.audio.max_distance_m },
    playback: { loop: m.playback.loop, autostart: m.playback.autostart },
  }
  writeFileSync(path, JSON.stringify(clean, null, 2))
  return undefined
}

export function registerInternal(app: express.Express, d: { tokens: string[]; queue: Queue; store: Store; leaseMs: number; tmpDir: string; maxBundleMb: number }) {
  const { queue, store } = d
  const json = express.json({ limit: '8kb' })
  mkdirSync(d.tmpDir, { recursive: true })
  const upload = multer({ dest: d.tmpDir, limits: { files: 2, fields: 4, fileSize: d.maxBundleMb * 1024 * 1024 } })

  const authed = (req: express.Request, res: express.Response) => {
    const t = Buffer.from(bearer(req) ?? '')
    const ok = t.length >= 24 && d.tokens.some((k) => k.length === t.length && timingSafeEqual(Buffer.from(k), t))
    if (!ok) res.status(401).json({ error: 'worker token required', code: 'unauthorized' })
    return ok
  }
  const idOf = (req: express.Request) => { const id = String(req.params.id); return ID_RE.test(id) ? id : '' }
  const answer = (res: express.Response, c: 'ok' | 'gone' | 'stolen') =>
    c === 'ok' ? res.json({ ok: true }) : c === 'gone' ? res.status(410).json({ error: 'the job no longer exists (cancelled)', code: 'gone' }) : res.status(409).json({ error: 'the lease expired and went to another worker', code: 'stolen' })

  app.post('/api/internal/jobs/claim', json, (req, res) => {
    if (!authed(req, res)) return
    const qualities = (Array.isArray(req.body?.qualities) ? req.body.qualities : ['standard']).filter(isQuality) as Quality[]
    const worker = String(req.body?.worker ?? 'worker').slice(0, 64)
    const l = queue.claim(worker, qualities)
    if (!l) return void res.status(204).end()
    const r = store.read(l.id)!
    res.json({
      id: l.id, lease: l.lease, lease_ms: d.leaseMs,
      job: { mode: r.mode, quality: r.quality ?? 'standard', frame_zoom: r.frame_zoom ?? 0, subject: r.subject ?? 'auto', height_m: r.height_m, effect: r.effect },
      source: `/api/internal/jobs/${l.id}/source?lease=${l.lease}`,
    })
  })

  app.get('/api/internal/jobs/:id/source', (req, res) => {
    if (!authed(req, res)) return
    const id = idOf(req)
    if (!id || !queue.owns(id, String(req.query.lease ?? ''))) return void res.status(409).json({ error: 'not your job', code: 'stolen' })
    const p = store.sourcePath(id)
    if (!existsSync(p)) return void res.status(410).json({ error: 'no source', code: 'gone' })
    res.sendFile(p, { dotfiles: 'allow', headers: { 'Content-Type': 'application/octet-stream' } })
  })

  app.post('/api/internal/jobs/:id/progress', json, (req, res) => {
    if (!authed(req, res)) return
    answer(res, queue.heartbeat(idOf(req), String(req.body?.lease ?? ''), Number(req.body?.progress)))
  })

  app.post('/api/internal/jobs/:id/fail', json, (req, res) => {
    if (!authed(req, res)) return
    answer(res, queue.fail(idOf(req), String(req.body?.lease ?? ''), String(req.body?.message ?? '').slice(0, 300)))
  })

  // Finished bundle: atlas.mp4 + manifest.json; validated as strictly as our own (validateBundle)
  app.put('/api/internal/jobs/:id/bundle', (req, res, next) => {
    if (!authed(req, res)) return
    const id = idOf(req)
    const lease = String(req.query.lease ?? '')
    if (!id || !queue.owns(id, lease)) return void res.status(409).json({ error: 'not your job', code: 'stolen' })
    upload.fields([{ name: 'atlas', maxCount: 1 }, { name: 'manifest', maxCount: 1 }])(req, res, async (err: unknown) => {
      const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>
      const cleanup = () => { for (const f of Object.values(files).flat()) rmSync(f.path, { force: true }) }
      try {
        if (err) { cleanup(); return void res.status(413).json({ error: 'bundle too large', code: 'too_large' }) }
        const atlas = files.atlas?.[0], manifest = files.manifest?.[0]
        if (!atlas || !manifest) { cleanup(); return void res.status(422).json({ error: 'atlas and manifest required', code: 'invalid' }) }
        const dir = mkdtempSync(join(d.tmpDir, 'b-'))
        renameSync(atlas.path, join(dir, 'atlas.mp4'))
        renameSync(manifest.path, join(dir, 'manifest.json'))
        const errors = await validateBundle(dir).catch((e) => [String((e as Error).message)])
        if (errors.length) { rmSync(dir, { recursive: true, force: true }); return void res.status(422).json({ error: 'bundle failed validation', code: 'invalid', errors: errors.slice(0, 10) }) }
        // check against the job and rebuild the manifest from known fields: the worker cannot slip in another mode, grid or "from"
        const why = rebuildManifest(join(dir, 'manifest.json'), store.read(id)!)
        if (why) { rmSync(dir, { recursive: true, force: true }); return void res.status(422).json({ error: `result is not for this job: ${why}`, code: 'invalid' }) }
        if (!queue.owns(id, lease)) { rmSync(dir, { recursive: true, force: true }); return void res.status(409).json({ error: 'lease expired', code: 'stolen' }) }
        rmSync(store.bundleDir(id), { recursive: true, force: true })
        renameSync(dir, store.bundleDir(id))
        answer(res, queue.complete(id, lease))
      } catch (e) { cleanup(); next(e) }
    })
  })

  // leases without a heartbeat go back to the queue, even if nobody comes for jobs
  setInterval(() => queue.expireLeases(), Math.max(500, Math.floor(d.leaseMs / 3))).unref()
}
