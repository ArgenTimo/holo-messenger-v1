// Store purchase verification (docs/mobile/06-monetization.md, "Payment"). The simplest path is in-app purchases
// through App Store and Google Play: money, taxes and refunds are the store's job; the server only verifies the receipt
// with the store and records the right. The client is never trusted: the server checks the receipt.
//
// fake — for development and tests: a receipt of the form "fake:<transaction id>:<sku>".
// apple / google — the real ones: App Store Server API (signed JWS transaction) and Google Play Developer API
// (purchases.products/subscriptionsv2.get by purchaseToken). Without keys — an honest refusal, not "bought for free".

export type StoreName = 'apple' | 'google'

export interface VerifiedPurchase {
  transactionId: string
  productId: string
  /** subscription — valid until; one-time purchase — absent */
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
    if (!m) throw new VerifyError('invalid', 'receipt not recognized')
    if (m[2] !== productId) throw new VerifyError('mismatch', 'receipt is for another product')
    return { transactionId: m[1], productId }
  }
}

/**
 * Real stores. What is needed to enable them (docs/mobile/06):
 *  apple:  App Store Server API key (.p8), Key ID, Issuer ID, bundle id — verify the JWS transaction from StoreKit 2
 *          (Apple certificate chain), App Store Server Notifications v2 for renewals and refunds.
 *  google: a service account with Play Developer API access, package name — purchases.products.get /
 *          purchases.subscriptionsv2.get by purchaseToken, Real-time developer notifications (Pub/Sub).
 * Until there are keys — refusal with code not_configured.
 */
export class StoresVerifier implements StoreVerifier {
  constructor(private cfg: { apple?: unknown; google?: unknown } = {}) {}
  async verify(store: StoreName): Promise<VerifiedPurchase> {
    if (!this.cfg[store]) throw new VerifyError('not_configured', `${store === 'apple' ? 'App Store' : 'Google Play'} purchase verification is not configured`)
    throw new VerifyError('not_configured', 'store purchase verification is not implemented yet (docs/mobile/06)')
  }
}

export function makeVerifier(kind: string): StoreVerifier {
  return kind === 'fake' ? new FakeVerifier() : new StoresVerifier()
}
