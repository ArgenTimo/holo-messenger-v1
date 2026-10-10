// Проверка покупок из магазинов (docs/mobile/06-monetization.md, «Оплата»). Самый простой путь — покупки внутри
// приложения через App Store и Google Play: деньги, налоги и возвраты — на магазине; сервер только проверяет чек
// у магазина и записывает право. Клиенту не верим никогда: чек проверяет сервер.
//
// fake — для разработки и тестов: чек вида «fake:<id транзакции>:<sku>».
// apple / google — настоящие: App Store Server API (подписанная JWS-транзакция) и Google Play Developer API
// (purchases.products/subscriptionsv2.get по purchaseToken). Без ключей — честный отказ, а не «купил бесплатно».

export type StoreName = 'apple' | 'google'

export interface VerifiedPurchase {
  transactionId: string
  productId: string
  /** подписка — до какого времени; разовая покупка — нет */
  expiresAt?: string
}

export class VerifyError extends Error {
  constructor(readonly code: 'invalid' | 'mismatch' | 'not_configured', msg: string) { super(msg) }
}

export interface StoreVerifier {
  verify(store: StoreName, productId: string, receipt: string): Promise<VerifiedPurchase>
}

export class FakeVerifier implements StoreVerifier {
  async verify(_store: StoreName, productId: string, receipt: string): Promise<VerifiedPurchase> {
    const m = /^fake:([\w.-]{1,64}):([\w.-]{1,64})$/.exec(receipt)
    if (!m) throw new VerifyError('invalid', 'чек не распознан')
    if (m[2] !== productId) throw new VerifyError('mismatch', 'чек на другой продукт')
    return { transactionId: m[1], productId }
  }
}

/**
 * Настоящие магазины. Что нужно, чтобы включить (docs/mobile/06):
 *  apple:  ключ App Store Server API (.p8), Key ID, Issuer ID, bundle id — проверка JWS-транзакции из StoreKit 2
 *          (подпись цепочкой Apple), уведомления App Store Server Notifications v2 для продлений и возвратов.
 *  google: сервисный аккаунт с доступом к Play Developer API, package name — purchases.products.get /
 *          purchases.subscriptionsv2.get по purchaseToken, Real-time developer notifications (Pub/Sub).
 * Пока ключей нет — отказ с кодом not_configured.
 */
export class StoresVerifier implements StoreVerifier {
  constructor(private cfg: { apple?: unknown; google?: unknown } = {}) {}
  async verify(store: StoreName): Promise<VerifiedPurchase> {
    if (!this.cfg[store]) throw new VerifyError('not_configured', `проверка покупок ${store === 'apple' ? 'App Store' : 'Google Play'} не настроена`)
    throw new VerifyError('not_configured', 'проверка покупок у магазина ещё не реализована (docs/mobile/06)')
  }
}

export function makeVerifier(kind: string): StoreVerifier {
  return kind === 'fake' ? new FakeVerifier() : new StoresVerifier()
}
