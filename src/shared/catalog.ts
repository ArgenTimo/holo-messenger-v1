// Что продаётся (docs/mobile/06-monetization.md). Монетизируются две вещи — качество объёма и эффекты.
// «Право» (feature) — то, что проверяет сервер при отправке: `quality:<id>`, `effect:<id>`.
// «Продукт» (sku) — то, что покупают в магазине или получают выдачей/промокодом/рефералом: набор прав.
// Цены здесь не живут — они в App Store / Google Play; sku совпадает с product_id в магазинах.
import { EFFECT_IDS, type EffectId } from './effects'
import { QUALITIES, type Quality } from './quality'

export type Feature = `quality:${Quality}` | `effect:${EffectId}`

/** Бесплатно всем, всегда: без этого сервис не пробуют */
export const FREE_FEATURES: Feature[] = [
  'quality:standard',
  'effect:hologram_classic', 'effect:hologram_warm', 'effect:clean', 'effect:ghost', 'effect:vhs',
]

export interface Product {
  sku: string
  /** что открывает */
  features: Feature[]
  /** вид покупки в магазине: разово навсегда или подписка */
  kind: 'non_consumable' | 'subscription'
}

const effects = (...ids: EffectId[]) => ids.map((id) => `effect:${id}` as Feature)
const paidEffects = EFFECT_IDS.filter((id) => !FREE_FEATURES.includes(`effect:${id}`))

export const CATALOG: Product[] = [
  { sku: 'quality.high', features: ['quality:high'], kind: 'non_consumable' },
  { sku: 'quality.max', features: ['quality:high', 'quality:max'], kind: 'non_consumable' },
  { sku: 'pack.fire', features: effects('demon', 'smolder', 'burn', 'ash'), kind: 'non_consumable' },
  { sku: 'pack.elements', features: effects('ice', 'electric', 'gold'), kind: 'non_consumable' },
  { sku: 'pack.digital', features: effects('digital', 'holo_rain'), kind: 'non_consumable' },
  // всё и «Ультра» — подписка: «Ультра» стоит до получаса GPU на сообщение
  { sku: 'pro', features: [...QUALITIES.map((q) => `quality:${q}` as Feature), ...effects(...paidEffects)], kind: 'subscription' },
]

export const isSku = (v: unknown): v is string => typeof v === 'string' && CATALOG.some((p) => p.sku === v)
export const featuresOf = (sku: string): Feature[] => CATALOG.find((p) => p.sku === sku)?.features ?? []
/** Какие продукты открывают право — для ответа «закрыто, вот что купить» */
export const productsFor = (f: Feature) => CATALOG.filter((p) => p.features.includes(f)).map((p) => p.sku)
