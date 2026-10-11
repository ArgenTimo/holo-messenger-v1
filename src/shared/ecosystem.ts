// HOLO ecosystem: this messenger is one product of the HOLO platform; the others are linked from every page.
// Mock until they have public addresses: a product without url is shown as "soon". Real addresses come from the
// server setting HOLO_ECOSYSTEM ("studio=https://…,viewer=https://…") via GET /api/v1/ecosystem — no rebuild needed.
export interface HoloProduct {
  id: string
  /** brand name — not translated */
  name: string
  url?: string
  /** this product */
  current?: boolean
}

export const HOLO_PRODUCTS: HoloProduct[] = [
  { id: 'messenger', name: 'HOLO Messenger', current: true },
  { id: 'studio', name: 'HOLO Studio' },
  { id: 'viewer', name: 'HOLO Viewer' },
  { id: 'animation', name: 'HOLO Animation Studio' },
  { id: 'marketing', name: 'HOLO Marketing Studio' },
]

/** "id=url,id=url" → the list with addresses; only http(s) addresses and known ids are taken */
export function withUrls(spec: string, list: HoloProduct[] = HOLO_PRODUCTS): HoloProduct[] {
  const urls = new Map<string, string>()
  for (const part of spec.split(',')) {
    const i = part.indexOf('=')
    if (i < 1) continue
    const id = part.slice(0, i).trim(), url = part.slice(i + 1).trim()
    if (/^https?:\/\/[^\s"'<>]+$/.test(url)) urls.set(id, url)
  }
  return list.map((p) => (urls.has(p.id) ? { ...p, url: urls.get(p.id) } : p))
}
