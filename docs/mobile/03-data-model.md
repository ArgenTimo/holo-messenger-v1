# 03 — Модель данных

Сущности и связи. **Есть** — уже в коде (JSON-файлы, `src/server/*`); **план** — для приложения (Postgres).
Имена полей — как в API (`04-api.md`).

```
account ─┬─< device_session          account ─┬─< entitlement ─> product(sku, каталог в коде)
         ├─< friendship >─ account             └─< purchase (store, transaction)
         └─< membership >─ conversation ─< message ─┬─ text
                                                     ├─ voice (media)
                                                     ├─ video_note (media)
                                                     └─ holo ─> holo_message (бандл: запись v1)
                                                              └─< holo_view (кто и когда смотрел)
promo ─< promo_redemption >─ account        account.referred_by ─> account
```

---

## Аккаунт — **есть** (`src/server/accounts.ts`)

| Поле | Тип | Смысл |
|---|---|---|
| `id` | `a_` + 16 hex | |
| `nick` | `^[a-z0-9_.]{3,20}$`, уникален, нижний регистр | по нему находят и добавляют в друзья |
| `token_sha256` | hex | токен устройства (`Authorization: Bearer`); на диске только хеш |
| `referral_code` | 8 символов без похожих (0/O, 1/l) | реферальная ссылка |
| `referred_by` | id | кто пригласил |
| `referral_rewarded` | bool | бонус за этого приглашённого уже выдан (после его первого сообщения) |
| `created_at` | ISO | |
| `banned_at` | ISO? | заблокирован модерацией: токен не принимается, ник не находится |
| `transfer` | `{code_sha256, until}`? | перенос на новый телефон: хеш одноразового кода, 10 минут |

**План:** `device_session` — несколько устройств на аккаунт (вход на новом телефоне по коду со старого); сейчас
аккаунт = устройство (`09`).

## Права — **есть** (`src/server/entitlements.ts`, `src/shared/catalog.ts`)

`entitlement`: `account_id, sku, source (purchase|grant|promo|referral), granted_at, expires_at?, ref?`.
Права аккаунта = `FREE_FEATURES` ∪ права всех активных записей (`expires_at` нет или в будущем).
`ref` — защита от повторов: id транзакции магазина, код промокода, id приглашённого.
`purchase`: транзакция магазина → аккаунт (одна покупка не открывает права двум аккаунтам).
`promo`: `code, sku, days, max_uses, valid_until?, redeemed_by[]`.

## Голо-сообщение — **есть** (`src/server/store.ts`, `MessageRecord`)

Текущая запись сообщения веб-версии и есть сущность голо-сообщения: статус обработки, бандл, токен ссылки,
`lifetime`, `views`, `first_viewed_at`, `deleted_at`, `quality`, `effect`, `author_account`, `sender_name`, `lang`.
В приложении она же становится вложением сообщения чата (`message.kind = holo` → `holo_message_id`).

Одноразовое, отправленное в беседу: `audience` (получатели — участники беседы, кроме автора) и `viewers` (кто когда
посмотрел впервые) — каждый смотрит свой раз; живёт, пока не посмотрели все, и час после последнего. **Есть.**
По ссылке (веб) — как раньше: общий `views` и `first_viewed_at`.
`subject` — что вырезать (`head`, `torso`, `full`, `object`; нет — `auto`). **Есть.**

## Друзья, беседы, сообщения — **есть** (`src/server/social.ts`: JSON-файлы `social/…`; Postgres — план)

| Сущность | Поля | Правила |
|---|---|---|
| `friendship` | `a, b, status (pending \| accepted \| blocked), requested_by, created_at` | пара упорядочена (`a < b`); заблокированный не видит ник и не пишет |
| `conversation` | `id, kind (direct \| group), title?, avatar_media_id?, created_by, created_at` | direct — ровно двое, создаётся при первом сообщении другу |
| `membership` | `conversation_id, account_id, role (owner \| admin \| member), joined_at, last_read_message_id` | группа — до 50 человек в первой версии |
| `message` | `id, conversation_id, author_id, kind (text \| voice \| video_note \| holo), body?, media_id?, holo_message_id?, created_at, edited_at?, deleted_at?` | текст ≤ 4000 символов; голос ≤ 5 мин; видео-кружок ≤ 60 с |
| `media` | `id, owner_id, kind, url, duration_ms, size, created_at` | хранилище — как бандлы (`02`) |

Жалобы — `social/reports.json`: `{id, reporter, target, reason, comment?, conversation_id?, message (снимок)?, status: open | dismissed | removed | banned}`.
Удаление аккаунта: связи — у обеих сторон, его сообщения — пометка «удалено» у всех, медиа и голо — физически, из групп — выходит.

Порядок в ленте — по `id` (монотонный: время + счётчик), не по `created_at`. Лента беседы — журнал `messages/<беседа>.jsonl`
(сообщения и пометки «удалено»); друзья — `friends/<аккаунт>.json` (связь хранится у обоих); медиа — `media/<id>.bin|json`.
