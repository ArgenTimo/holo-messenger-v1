// What is sold (docs/mobile/06-monetization.md). Two things are monetized: volume quality and effects.
// A "feature" is what the server checks at send time: `quality:<id>`, `effect:<id>`.
// A "product" (sku) is what is bought in a store or received as a grant/promo code/referral: a set of features.
// Prices do not live here — they are in the App Store / Google Play; the sku equals the store product_id.
import { EFFECT_IDS, type EffectId } from './effects'
import { QUALITIES, type Quality } from './quality'

export type Feature = `quality:${Quality}` | `effect:${EffectId}`

/** Free for everyone, always: without it nobody tries the service */
export const FREE_FEATURES: Feature[] = [
  'quality:standard',
  'effect:hologram_classic', 'effect:hologram_warm', 'effect:clean', 'effect:ghost', 'effect:vhs',
]

export interface Product {
  sku: string
  /** what it unlocks */
  features: Feature[]
  /** store purchase type: one-time forever or subscription */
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
  // everything plus "Ultra" is a subscription: "Ultra" costs up to half an hour of GPU per message
  { sku: 'pro', features: [...QUALITIES.map((q) => `quality:${q}` as Feature), ...effects(...paidEffects)], kind: 'subscription' },
  // the same Pro billed yearly (cheaper per month); a free trial is the store's introductory offer, not a server grant
  { sku: 'pro.year', features: [...QUALITIES.map((q) => `quality:${q}` as Feature), ...effects(...paidEffects)], kind: 'subscription' },
]

export const isSku = (v: unknown): v is string => typeof v === 'string' && CATALOG.some((p) => p.sku === v)
export const featuresOf = (sku: string): Feature[] => CATALOG.find((p) => p.sku === sku)?.features ?? []
/** Which products unlock a feature — for the "locked, here is what to buy" answer */
export const productsFor = (f: Feature) => CATALOG.filter((p) => p.features.includes(f)).map((p) => p.sku)
