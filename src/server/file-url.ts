// Выдача файлов спрятана за стратегией (docs/08): переезд на подписанные ссылки или CDN не ломает клиента.
export interface FileUrlStrategy {
  urlFor(token: string, file: string): string
}

/** Первая реализация: всё через собственный эндпоинт API. */
export class ProxyUrlStrategy implements FileUrlStrategy {
  urlFor(token: string, file: string) {
    return `/api/v1/bundles/${token}/${file}`
  }
}
