# 06 — Монетизация

## Что продаём

Права (features) — `quality:<id>` и `effect:<id>`. Продукты (sku) — наборы прав. Всё в `src/shared/catalog.ts`.

| sku | Вид | Открывает |
|---|---|---|
| — (бесплатно) | | `quality:standard`; эффекты `hologram_classic`, `hologram_warm`, `clean`, `ghost`, `vhs` |
| `quality.high` | разово | качество «Высокое» |
| `quality.max` | разово | «Высокое» + «Максимум» |
| `pack.fire` | разово | demon, smolder, burn, ash |
| `pack.elements` | разово | ice, electric, gold |
| `pack.digital` | разово | digital, holo_rain |
| `pro` | подписка | все качества, включая «Ультру», и все эффекты |

«Ультра» — только в подписке: до получаса GPU на сообщение, разовая покупка навсегда не окупится.
Цены — в магазинах, не в коде (`09`). Id продукта в App Store Connect и Google Play Console = `sku`.

## Закрыто на сервере, не в интерфейсе

При `HOLO_MONETIZATION=on` сервер проверяет права **при отправке** (`POST /api/v1/messages`, `POST /api/v1/previews`):
нет права → `402 { code: "locked", features: [...], products: [...] }` — что закрыто и что это открывает.
Интерфейс рисует замки по `GET /api/v2/me/entitlements`, но это только подсказка: подделанный клиент получит 402.
Права проверяются у **автора** (`Bearer`); получатель смотрит любое сообщение бесплатно — эффект и качество уже
выбраны и оплачены отправителем (это и есть реклама платного).
Без `HOLO_MONETIZATION` (сейчас на вебе) всё открыто — включать вместе с выходом приложения.

## Оплата — через магазины

Самый простой путь: покупки внутри приложения (StoreKit 2 на iOS, Play Billing на Android). Магазин принимает деньги,
считает налоги, делает возвраты. Свой платёжный провайдер для цифровых товаров в приложении магазины не разрешают
(кроме исключений по регионам — не трогаем).

Поток:

1. Приложение покупает продукт `sku` средствами магазина.
2. Отправляет чек на сервер: `POST /api/v2/purchases {store, product_id, receipt}`.
   iOS — подписанная JWS-транзакция из StoreKit 2; Android — `purchaseToken`.
3. Сервер проверяет чек **у магазина** (`src/server/store-verify.ts`), привязывает транзакцию к аккаунту
   (одна транзакция — один аккаунт; повтор — без дублей) и записывает право (подписка — с `expires_at`).
4. Приложение завершает транзакцию у магазина (`finish()` / `acknowledge`) только после ответа 200.

Что нужно, чтобы включить настоящие магазины (`StoresVerifier`, сейчас честно отвечает `not_configured`):

| Магазин | Ключи | Проверка | Продления и возвраты |
|---|---|---|---|
| Apple | App Store Server API: `.p8`, Key ID, Issuer ID, bundle id | подпись JWS (цепочка Apple), `productId`, `bundleId`, `environment` | App Store Server Notifications v2 → новый маршрут `POST /api/v2/stores/apple` |
| Google | сервисный аккаунт с Play Developer API, package name | `purchases.products.get` / `purchases.subscriptionsv2.get` | Real-time developer notifications (Pub/Sub) → `POST /api/v2/stores/google` |

Возврат или отзыв → право с этим `ref` снимается (📐 `ents.revoke(ref)`).
**Восстановить покупки** (новое устройство, переустановка): приложение отдаёт текущие транзакции магазина тем же
`POST /api/v2/purchases`; транзакция уже на этом аккаунте — 200; на другом — 409 (перенос — `09`).
Для разработки: `HOLO_STORE_VERIFIER=fake`, чек `fake:<txn>:<sku>` — так работает эмулятор (`08`).

## Выдать бесплатно: на время, промо, рефералы

| Способ | Как | Защита |
|---|---|---|
| Выдача | `POST /api/v2/admin/grants {nick, sku, days}` с `HOLO_ADMIN_TOKEN` | только админ |
| Промокод | `POST /api/v2/admin/promos {code, sku, days, max_uses, valid_until?}`; человек вводит в профиле → `POST /api/v2/promo/redeem` | один раз на аккаунт; лимит использований; срок |
| Реферал | приглашённый создаёт аккаунт с `referral_code`; **когда он отправит первое сообщение** — обоим `HOLO_REFERRAL_GRANT` (по умолчанию `pro:7`, 7 дней Pro) | один раз на приглашённого; пригласившему — не больше `HOLO_REFERRAL_MAX` (20); аккаунты — не больше `HOLO_ACCOUNTS_PER_HOUR` с адреса |

Выдачи складываются с покупками (права — объединение всех активных записей), истекают сами (`expires_at`).
