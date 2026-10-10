# 04 — API

**✅ есть** — работает в этом репозитории, покрыто тестами. **📐 спроектировано** — делать при сборке приложения.
Все ответы — JSON; ошибки — `{ error: "<текст для человека>", code: "<машинный код>" }`. Клиент решает по `code`,
текст показывает как есть только если нет своего перевода (тексты ошибок — по-русски).

Авторизация приложения: `Authorization: Bearer <токен аккаунта>` (выдаётся один раз при создании аккаунта, хранить
в Keychain/Keystore). Через ngrok-туннель — ещё заголовок `ngrok-skip-browser-warning: 1` (см. `src/client/net.ts`).

---

## v1 — голо-сообщения ✅ (`src/server/app.ts`, подробно — `docs/08`)

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/v1/health` | `{ok, gpu, qualities[], …}` — живой ли сервер, какие качества сейчас доступны |
| POST | `/api/v1/messages` | multipart: `video` + `mode`, `effect_id`, `effect` (JSON параметров), `shape`, `quality`, `height_m`, `lift_m`, `frame_zoom`, `lifetime` (`once` \| `days_7` \| `days_30`), `sender_name`, `lang`; или `preview_id` вместо видео (публикация черновика) → 202 `{id, token, url, delete_key}`. С `Bearer` запись помечается автором-аккаунтом (`author_account`) — нужно для прав и once |
| POST / DELETE | `/api/v1/previews`, `/api/v1/previews/:id` | черновик для студии (выбор эффекта до отправки); отмена черновика |
| GET | `/api/v1/messages/:id/status` | `{status, progress, reason_code?}` — опрашивать раз в 1–2 с (📐 в приложении — событие WS `holo.ready`) |
| GET | `/api/v1/bundles/:token/manifest.json`, `atlas.mp4` | бандл; запрос манифеста = просмотр (кроме автора: `X-Holo-Author: <delete_key>` или `Bearer` автора) |
| GET | `/api/v1/bundles/:token/card.png` | карточка 1200×630 — превью в ленте и для ссылок |
| GET | `/m/:token` | веб-просмотрщик (запасной путь без приложения) |
| GET | `/.well-known/apple-app-site-association`, `/.well-known/assetlinks.json` | связь домена с приложением (при заданных `HOLO_APP_*`) |

Отказы при отправке: `402 locked` (нет права, `{feature, products[]}`), `429 rate_limited`, `413 too_large`,
`422 invalid`, `503 busy`.

## v2 — аккаунты и права ✅ (`src/server/api-v2.ts`)

| Метод | Путь | Тело / ответ |
|---|---|---|
| POST | `/api/v2/accounts` | `{referral_code?}` → 201 `{account_id, token, referral_code}`; неизвестный код — 422 `invalid`; лимит на адрес — 429 |
| GET | `/api/v2/me` | `{account_id, nick \| null, referral_code}` |
| PATCH | `/api/v2/me` | `{nick}` → 200 `{nick}` / 409 `taken` / 422 `invalid` |
| GET | `/api/v2/users/:nick` | `{nick}` или 404 — проверка «есть такой» перед заявкой в друзья |
| GET | `/api/v2/catalog` | `{free: feature[], products: [{sku, features[], kind: non_consumable\|subscription}], enforced, test_purchases}`; id продукта в магазине = `sku`; `enforced` — права закрыты на сервере (рисовать замки) |
| GET | `/api/v2/me/entitlements` | `{features[], entitlements[]}` — по ним интерфейс рисует замки |
| POST | `/api/v2/purchases` | `{store: apple\|google, product_id, receipt}` → 200 `{features, entitlements}`; повтор той же транзакции — 200 без дублей; транзакция другого аккаунта — 409 `taken`; магазин не настроен — 422 `not_configured`. Dev/тест (`HOLO_STORE_VERIFIER=fake`): `receipt = fake:<txn>:<sku>` |
| POST | `/api/v2/promo/redeem` | `{code}` → 200 `{features, entitlements}` / 404 `not_found` / 409 `used` / 410 `exhausted` |
| POST | `/api/v2/admin/grants` | `Bearer <HOLO_ADMIN_TOKEN>`; `{nick \| account_id, sku, days 1..3650}` — выдать доступ на время |
| POST | `/api/v2/admin/promos` | `Bearer <HOLO_ADMIN_TOKEN>`; `{code, sku, days, max_uses, valid_until?}` |

## internal — воркеры ✅ (`src/server/internal-api.ts`, протокол — `07-scaling.md`)

`POST /api/internal/jobs/claim`, `GET …/:id/source`, `POST …/:id/progress`, `POST …/:id/fail`, `PUT …/:id/bundle`.
Токен воркера, не аккаунта. Приложению не нужен.

---

## v2 — общение 📐

| Метод | Путь | Смысл |
|---|---|---|
| POST | `/api/v2/friends` | `{nick}` → заявка (или сразу дружба, если встречная заявка уже есть) |
| GET | `/api/v2/friends` | `{friends[], incoming[], outgoing[]}` |
| POST | `/api/v2/friends/:nick/accept` · `/decline` · `/block` | |
| DELETE | `/api/v2/friends/:nick` | удалить из друзей |
| POST | `/api/v2/conversations` | `{kind: direct, nick}` (идемпотентно — вернёт существующий) или `{kind: group, title, nicks[]}` |
| GET | `/api/v2/conversations` | список с последним сообщением и непрочитанными; `?after=<cursor>` |
| PATCH | `/api/v2/conversations/:id` | название, аватар (группа, owner/admin) |
| POST / DELETE | `/api/v2/conversations/:id/members[/:nick]` | добавить / удалить участника; выйти — DELETE себя |
| GET | `/api/v2/conversations/:id/messages` | `?before=<id>&limit=50` — лента назад |
| POST | `/api/v2/conversations/:id/messages` | `{kind: text, body}` · `{kind: voice\|video_note, media_id}` · `{kind: holo, holo_id}`; заголовок `Idempotency-Key` |
| POST | `/api/v2/conversations/:id/read` | `{message_id}` — прочитано до |
| DELETE | `/api/v2/messages/:id` | удалить своё (у всех) |
| POST | `/api/v2/media` | multipart: голос / видео-кружок → `{media_id, url, duration_ms}` |
| POST | `/api/v2/devices` | `{platform: ios\|android, push_token}` — для push |

Голо-сообщение в чат: сначала `POST /api/v1/messages` (с `Bearer`), потом `POST …/messages {kind: holo, holo_id}` сразу —
не дожидаясь готовности; собеседник видит «готовится…», потом сообщение само становится готовым (WS `holo.ready`).

Правила, которые проверяет сервер (не приложение): писать можно только участникам беседы; в direct — только другу
(или первое сообщение = заявка, решение в `09`); заблокированный не пишет и не находится по нику.

## Реалтайм 📐

`GET /api/v2/ws` (WebSocket, токен в первом сообщении `{type: auth, token}` — не в URL).
События сервера: `message.new`, `message.deleted`, `holo.progress {holo_id, progress}`, `holo.ready {holo_id}`,
`read {conversation_id, account, message_id}`, `typing`, `friend.request`, `friend.accepted`, `entitlements.changed`.
Связь пропала — клиент переподключается и дочитывает ленты по курсорам; WS — ускоритель, не единственный источник.

Push (APNs/FCM) — когда приложение не на экране: новое сообщение, голо готово, заявка в друзья. В push — только
«от кого» и тип, без текста (до решения о шифровании, `09`).
