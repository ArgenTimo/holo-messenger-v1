import express from 'express'
import type { Config } from './config'

export function createApp(cfg: Config) {
  const app = express()
  app.disable('x-powered-by')

  app.get('/api/v1/health', (_req, res) => {
    res.json({ ok: true, public_base_url: cfg.publicBaseUrl, segmentation: cfg.segmentation, depth: cfg.depth })
  })

  return app
}
