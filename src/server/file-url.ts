// File delivery sits behind a strategy (docs/08): moving to signed URLs or a CDN does not break the client.
export interface FileUrlStrategy {
  urlFor(token: string, file: string): string
}

/** First implementation: everything through our own API endpoint. */
export class ProxyUrlStrategy implements FileUrlStrategy {
  urlFor(token: string, file: string) {
    return `/api/v1/bundles/${token}/${file}`
  }
}
