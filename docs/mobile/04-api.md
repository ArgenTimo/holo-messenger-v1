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
| GET | `/api/v1/ecosystem` | `{products: [{id, name, url?, current?}]}` — другие продукты HOLO (макет; адреса — `HOLO_ECOSYSTEM`) |
| GET | `/api/v1/health` | `{ok, gpu, qualities[], …}` — живой ли сервер, какие качества сейчас доступны |
| POST | `/api/v1/messages` | multipart: `video` + `mode`, `effect_id`, `effect` (JSON параметров), `shape`, `quality`, `height_m`, `lift_m`, `frame_zoom`, `lifetime` (`once` \| `days_7` \| `days_30`), `subject` (`auto` \| `head` \| `torso` \| `full` \| `object` — что вырезать), `depth_amount` (0.2–2.5, «объёмность» — множитель рельефа; применяется при выдаче, без пересчёта), `sender_name`, `lang`; или `preview_id` вместо видео (публикация черновика) → 202 `{id, token, url, delete_key}`. С `Bearer` запись помечается автором-аккаунтом (`author_account`) — нужно для прав и once |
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
| GET | `/api/v2/me` | `{account_id, nick \| null, referral_code, add_policy}` |
| PATCH | `/api/v2/me` | `{add_policy: everyone \| invite}` — кто может добавить по нику (invite — только по ссылке-приглашению; заявка по нику → 403 `invite_only`); `{nick}` → 200 `{nick}` / 409 `taken` / 422 `invalid` |
| GET | `/api/v2/users/:nick` | `{nick}` или 404 — проверка «есть такой» перед заявкой в друзья |
| GET | `/api/v2/catalog` | `{free: feature[], products: [{sku, features[], kind: non_consumable\|subscription}], enforced, test_purchases}`; id продукта в магазине = `sku`; `enforced` — права закрыты на сервере (рисовать замки) |
| GET | `/api/v2/me/entitlements` | `{features[], entitlements[]}` — по ним интерфейс рисует замки |
| POST | `/api/v2/purchases` | `{store: apple\|google, product_id, receipt}` → 200 `{features, entitlements}`; повтор той же транзакции — 200 без дублей; транзакция другого аккаунта — 409 `taken`; магазин не настроен — 422 `not_configured`. Dev/тест (`HOLO_STORE_VERIFIER=fake`): `receipt = fake:<txn>:<sku>` |
| POST | `/api/v2/me/transfer` | старый телефон: `{code, expires_in_s: 600}` — одноразовый код переноса |
| POST | `/api/v2/accounts/claim` | новый телефон: `{code}` → `{account_id, token, nick, referral_code}`; старый токен перестаёт действовать; 404 — код не подошёл/истёк; лимит попыток с адреса |
| DELETE | `/api/v2/me` | `{confirm: true}` → 204: удаление аккаунта (App Store 5.1.1(v)) — его сообщения у всех становятся «удалено», медиа и голо удаляются физически, из групп и друзей уходит, права — прочь, ник свободен |
| POST | `/api/v2/promo/redeem` | `{code}` → 200 `{features, entitlements}` / 404 `not_found` / 409 `used` / 410 `exhausted` |
| POST | `/api/v2/admin/grants` | `Bearer <HOLO_ADMIN_TOKEN>`; `{nick \| account_id, sku, days 1..3650}` — выдать доступ на время |
| POST | `/api/v2/admin/promos` | `Bearer <HOLO_ADMIN_TOKEN>`; `{code, sku, days, max_uses, valid_until?}` |

## internal — воркеры ✅ (`src/server/internal-api.ts`, протокол — `07-scaling.md`)

`POST /api/internal/jobs/claim`, `GET …/:id/source`, `POST …/:id/progress`, `POST …/:id/fail`, `PUT …/:id/bundle`.
Токен воркера, не аккаунта. Приложению не нужен.

---

## v2 — общение ✅ (`src/server/api-social.ts`, `social.ts`, тесты — `tests/social.test.ts`)

Всё — с `Bearer`. Для заявок и бесед нужен ник (иначе 409 `no_nick`). Ответы о людях — только ники.

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/v2/friends` | `{friends[], incoming[], outgoing[], blocked[]}`, элементы `{nick, since}` |
| POST | `/api/v2/friends` | `{code}` — по ссылке-приглашению: аккаунт, созданный по этому приглашению, — сразу друзья; любой другой — заявка (ссылка публичная: даёт право спросить, а не добавить). `{nick}` → 201 `{state: outgoing}` (заявка) или 200 `{state: friends}` (встречная уже была); нет / скрыт блокировкой — 404; лимит заявок — 429 |
| POST | `/api/v2/friends/:nick/accept` | принять входящую |
| POST | `/api/v2/friends/:nick/decline`, DELETE `/api/v2/friends/:nick` | отклонить / отменить свою / удалить из друзей — связь пропадает у обоих |
| POST · DELETE | `/api/v2/friends/:nick/block` | заблокировать (он не находит ваш ник, не пишет, ничего не узнаёт) / разблокировать |
| POST | `/api/v2/conversations` | `{kind: direct, nick}` → 200, одна беседа на пару (только друзья, иначе 403 `not_friends`); `{kind: group, title, nicks[]}` → 201 (только свои друзья, до 50 человек) |
| GET | `/api/v2/conversations` | `{conversations: [{id, kind, title \| peer, members[{nick, role}], last_message, unread, last_read}]}` — по последней активности |
| GET · PATCH | `/api/v2/conversations/:id` | беседа; `{title}` — переименовать (владелец/админ группы) |
| POST | `/api/v2/conversations/:id/members` | `{nick}` — добавить в группу своего друга (любой участник) |
| DELETE | `/api/v2/conversations/:id/members/:nick` | себя — выйти; другого — владелец/админ. Ушёл владелец — владеет самый давний участник |
| GET | `/api/v2/conversations/:id/messages` | `?before=<id>&limit=50` (до 100) — страница назад, по возрастанию id |
| POST | `/api/v2/conversations/:id/messages` | `{kind: text, body ≤ 4000}` · `{kind: voice\|video_note, media_id}` · `{kind: holo, holo_id}` → 201; `Idempotency-Key` — повтор вернёт то же сообщение; лимит 600/ч |
| DELETE | `/api/v2/conversations/:id/messages/:mid` | удалить своё у всех (остаётся «удалено») |
| POST | `/api/v2/conversations/:id/read` | `{message_id}` → `{unread}` |
| POST | `/api/v2/media` | multipart `file` + `kind: voice\|video_note` → 201 `{media_id, duration_ms}`; тип по содержимому (webm/mp4), голос ≤ 5 мин, кружок ≤ 60 с, ≤ 25 МБ |
| GET | `/api/v2/media/:id` | файл — владельцу и участникам беседы, куда отправлен; остальным 404 |
| POST | `/api/v2/reports` | жалоба: `{reason: spam\|abuse\|nudity\|violence\|other, comment?, nick}` или `{…, conversation_id, message_id}` (только из своей беседы; содержимое сохраняется снимком) → 201; 30 в сутки |
| GET | `/api/v2/admin/reports` | `Bearer <HOLO_ADMIN_TOKEN>`, `?status=open\|all\|…` — жалобы с никами и снимком сообщения |
| POST | `/api/v2/admin/reports/:id` | `{action: dismiss \| remove \| ban}` — оставить / удалить сообщение у всех / удалить и заблокировать аккаунт (токен больше не принимается, ник не находится) |
| POST | `/api/v2/devices` | `{platform: ios\|android, push_token, lang}` → 201 — телефон для push (до 10 на аккаунт; токен принадлежит последнему вошедшему) |
| DELETE | `/api/v2/devices` | `{push_token}` → 204 — выход на телефоне |
| PATCH | `/api/v2/conversations/:id/messages/:mid` | `{body}` — исправить свой текст в течение 15 минут → `edited_at`; событие `message.edited` |
| POST · DELETE | `/api/v2/conversations/:id/messages/:mid/reactions` | `{emoji}` из шести; одна реакция на человека; в сообщении — `reactions: [{emoji, count, mine}]`; событие `message.reaction` |
| POST | `/api/v2/conversations/:id/messages/:mid/opened` | получатель открыл голо (обычное) — автору «Открыто»; событие `holo.opened` только автору. У одноразового — из записи сервера |
| GET | `/api/v2/holo/:id/poster.jpg` | постер голо для пузыря: человек из первого кадра на тёмном фоне; только автору и участникам бесед, куда отправлено; одноразовое — 404 `once` (лица не показываем) |
| GET | `/api/v2/invites/:code` | кто приглашает: `{nick, friends}` — приложение спрашивает «добавить?» до любого действия (ссылка с `?ref=` не должна действовать сама); своё, заблокированные, неизвестные — 404 |
| GET | `/api/v2/nicks/:nick` | всегда 200: `{valid, available, found, invite_only?}` — проверка ника при наборе |
| GET | `/api/v1/demo` | `{token}` — демо-голограмма для приветствия (`HOLO_DEMO_TOKEN`; нет — `null`) |
| PUT | `/api/v2/conversations/:id/mute` | `{for: 1h \| 8h \| 1w \| forever \| off}` → `{muted_until}` — без push из этой беседы (события приходят); `muted_until` — в ответе беседы, только для себя |
| POST | `/api/v2/conversations/:id/typing` | → 204; событие `typing {conversation_id, nick}` остальным, не чаще раза в 2 с |

Сообщение: `{id, conversation_id, author: nick, kind, created_at, body? | media{id, duration_ms, url}? | holo{id, token, url, status, progress, lifetime, once, viewed_at?}?, deleted?}`.
id монотонные (`g` + время + счётчик) — порядок ленты по id.

**Голо в беседу:** сначала `POST /api/v1/messages` (с `Bearer`), сразу — `POST …/messages {kind: holo, holo_id}`, не дожидаясь
готовности: у собеседников «готовится…», потом событие `holo.ready` (прогресс — `GET /api/v1/messages/:id/status`).
Отправить можно только своё. **Одноразовое в беседе** — для её участников: каждый смотрит один раз (час на перезагрузку,
потом 410 `viewed`), по ссылке без аккаунта или чужим — 403 `members_only`; автор — сколько угодно; файлы удаляются,
когда посмотрели все получатели (+ час) или через 30 дней. Отправить одноразовое можно один раз (409 `used`).

Правила — на сервере: писать можно только участникам; в личной — только другу; заблокированный не пишет и не находит.

## Реалтайм ✅ долгий опрос · 📐 WebSocket

`GET /api/v2/events` → `{cursor}`; потом `GET /api/v2/events?after=<cursor>` — сразу, если есть новое, иначе ждёт до 25 с
(`&wait=0..25`). Ответ `{cursor, events: [{seq, type, data}], reset}`; `reset` — сервер перезапускался или пропущено
много: перечитать беседы. Работает через любой прокси и ngrok.
События: `message.new {conversation_id, message}`, `message.deleted`, `read {conversation_id, nick, message_id}`,
`conversation.updated`, `friend.request {nick}`, `friend.accepted {nicks, by}` (by — кто сделал дружбу: ему баннер «приняли заявку» не нужен), `friend.removed`,
`holo.ready` / `holo.failed {conversation_id, holo_id}` — обработка голо, отправленного в беседу, закончилась (своя или внешний воркер).
📐 WebSocket — та же лента событий; 📐 `holo.progress`, `typing`, `entitlements.changed`.

Push ✅ (основа, `src/server/push.ts`): только тем, кто **не в сети** (нет ожидающего `/api/v2/events` и не спрашивал
дольше 35 с). Новое сообщение, заявка в друзья, голо готово (голо в обработке — push не при отправке, а когда готово).
Текст — на языке телефона (`lang` при регистрации, словари `push.*`): «кто» + «что» (новое сообщение / голосовое /
видеосообщение / голограмма), **без содержимого**; в группе — название группы и «ник: что». `data: {type, conversation_id | nick}`.
Доставка: `HOLO_PUSH=log` — в `<storage>/push.log` (разработка, тесты); по умолчанию — магазины: APNs (.p8, Key ID, Team ID,
bundle id; HTTP/2 + JWT ES256) и FCM HTTP v1 (сервисный аккаунт) — 📐 до ключей честно не отправляется (как проверка покупок).
Удаление аккаунта и перенос на новый телефон забывают его устройства.
## Поведение при блокировке (как в WhatsApp)

Заблокированный не узнаёт о блокировке: он по-прежнему видит друга и может писать; его сообщения сохраняются только у него
(«одна галочка») и не доставляются заблокировавшему — даже после разблокировки. «Печатает» и реакции отбрасываются,
отметки о прочтении замирают на момент блокировки. У заблокировавшего вместо поля ввода — «Вы заблокировали @x · Разблокировать».
