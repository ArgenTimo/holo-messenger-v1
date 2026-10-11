import { describe, it, expect, afterEach } from 'vitest'
import { startServer, getJson, type RunningServer } from './helpers/server'
import { HOLO_PRODUCTS, withUrls } from '../src/shared/ecosystem'

// Links to the other HOLO platform products: a mock list; addresses come from HOLO_ECOSYSTEM without a rebuild
describe('HOLO ecosystem links', () => {
  let s: RunningServer
  afterEach(async () => { await s?.stop() })

  it('only http(s) addresses for known products are taken; the rest stay "soon"', () => {
    const list = withUrls('studio=https://studio.example, viewer=javascript:alert(1), nope=https://x.example, marketing=https://m.example/a?b="c"')
    expect(list.find((p) => p.id === 'studio')!.url).toBe('https://studio.example')
    expect(list.find((p) => p.id === 'viewer')!.url).toBeUndefined()
    expect(list.find((p) => p.id === 'marketing')!.url).toBeUndefined()
    expect(list.map((p) => p.id)).toEqual(HOLO_PRODUCTS.map((p) => p.id))
    expect(list.filter((p) => p.current).map((p) => p.id)).toEqual(['messenger'])
  })

  it('the server hands out the list with addresses from HOLO_ECOSYSTEM', async () => {
    s = await startServer({ HOLO_ECOSYSTEM: 'studio=https://studio.example' })
    const r = await getJson(`${s.base}/api/v1/ecosystem`)
    expect(r.status).toBe(200)
    expect(r.json.products.find((p: any) => p.id === 'studio').url).toBe('https://studio.example')
    expect(r.json.products.find((p: any) => p.id === 'animation').url).toBeUndefined()
  })
})
