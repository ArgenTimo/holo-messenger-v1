# 05 — Голо-сообщение в приложении

## Бандл — тот же

Приложение скачивает `manifest.json` и `atlas.mp4` по тем же адресам, что веб (`04-api.md`), и рисует их сам.
Формат — `docs/03`. Атлас — H.264 MP4, три плитки в кадре: **COLOR | ALPHA | DEPTH** (`atlas.layout`).
Декодирование — системный плеер (AVPlayer / ExoPlayer, в Unity — `VideoPlayer` в `RenderTexture`), звук — дорожка
того же файла.

Поля манифеста, на которые смотрит приложение:

| Поле | Зачем |
|---|---|
| `mode` | `flat` — плоскость; `volumetric` — сетка `grid_w × grid_h`, вершины смещаются по DEPTH |
| `geometry.world_height_m`, `depth_scale`, `near_m`, `far_m` | размер в комнате и глубина рельефа |
| `effect` (`id`, `params`) | эффект как числа — см. ниже |
| `shape`, `shape_view` | форма плоского (прямоугольник, овал, круг…) и как вписан кадр — `src/shared/manifest.ts` |
| `projector` | стиль и размер «проектора» под голограммой |
| `audio` | пространственный звук: `ref_distance_m`, `rolloff`, `max_distance_m` |
| `once`, `sender_name` | заставка: «одноразовое», «от кого» (ставит сервер из записи) |

Новые необязательные поля приложение обязано игнорировать, а не падать: так сервер добавляет возможности без
обновления приложения.

---

## Шейдер — порт одного файла

Эталон — `src/client/scene/hologram-material.ts` (вершинный + фрагментный GLSL, ~400 строк) и подключаемые
`shapes-glsl.ts`, `contact.ts`. В Unity (вариант A из `02`) — один URP-шейдер с теми же uniform:

| Группа | Uniform | Откуда |
|---|---|---|
| Источник | `uAtlas`, `uSource`, `uTexel`, `uCrop`, `uMode`, `uShell`, `uGridStep`, `uCellM`, `uDepthScale` | манифест + кадр видео |
| Форма | `uShape`, `uOval`, `uView` | `shape`, `shape_view` |
| Эффект | `uEffect` (индекс — `EFFECT_INDEX`), `uTint`, `uTint2`, `uOpacity`, `uRim`, `uScanDensity`, `uScanSpeed`, `uScanStrength`, `uFlicker`, `uGlitch`, `uNoise`, `uChroma`, `uWobble`, `uPixel`, `uPixelPx`, `uHeat`, `uHeatHeight`, `uChar`, `uCharGlow`, `uFrost`, `uCrackScale`, `uMetal`, `uSparks`, `uRain`, `uDissolve` | `effect.params` (диапазоны и необязательные — `PARAM_RANGES`, `OPTIONAL_RANGES`, `effectParam`) |
| Появление | `uStage` (`STAGE_INDEX`), `uReveal`, `uTime` | `EFFECT_STAGE`, время с начала |
| Касание | `uContactOn`, `uContactDepth`, `uContactFromView`, `uContactVp`, `uContactProj`, `uContactClear`, `uContactBand` | карта глубины AR (ниже) |

Сцены вокруг (проектор, частицы, лучи, пентаграмма, туман…) — `stages.ts`, `particles.ts`, `rays.ts`, тоже по
`EFFECT_STAGE` и `PARTICLE_LOOKS`.

**Как проверить порт:** веб-студия и веб-просмотр уже сверяются снимками (`tests/e2e/studio.e2e.ts`). Для приложения —
та же сцена (`fixtures/`-бандл, эффект, кадр N, камера спереди и сбоку) в вебе и в приложении, сравнение картинок
с допуском. Эмулятор (`08`) показывает веб-эталон рядом.

## Эффекты — данные

`src/shared/effects.ts` — пресеты 14 эффектов, ручки (`EFFECT_KNOBS` — у каждого эффекта свои), `applyKnobs`.
Новый **пресет** (сочетание существующих чисел) — только сервер и данные; новый **слой** шейдера (новая математика) —
обновление приложения. Поэтому список эффектов приложение берёт из каталога (`GET /api/v2/catalog` + пресеты),
а неизвестный `effect.id` рисует ближайшим известным `uEffect` по числам из `params`.

## Касание (глитч вокруг руки)

Логика — `src/client/scene/contact.ts`: для каждого пикселя голограммы — расстояние до ближайшей реальной
поверхности по карте глубины телефона; ближе голограммы — пиксель закрыт; до 1 см — пусто; ещё 1–2 см — глитч
в цветах эффекта. В приложении карта глубины — `AROcclusionManager.environmentDepthTexture` (ARKit LiDAR / ARCore
Depth API); на устройствах без глубины касание выключено (`uContactOn = 0`), всё остальное работает.

## AR-сцена

Поведение — как веб `docs/06` и `src/client/viewer/ar.ts`: поиск поверхности → проектор ставится касанием
(на поверхность, лицом к телефону, с якорем) → голограмма появляется сценой эффекта. Касание, когда поверхность
не найдена, — голограмма прямо перед телефоном, в воздухе.
Пауза, повтор, «ответить ◉» — поверх AR. Освещение — оценка света AR (сейчас: `light-estimation`).

---

## Ссылки и установка

Сервер уже умеет (при заданных переменных; пусто — ничего не показывает):

| Переменная | Что включает |
|---|---|
| `HOLO_APP_IOS_ID` | Smart App Banner на `/m/:token` (`apple-itunes-app` c `app-argument` = ссылка) |
| `HOLO_APP_IOS_URL` | кнопка App Store на заставке |
| `HOLO_APP_IOS_TEAM` + `HOLO_APP_IOS_BUNDLE` | `/.well-known/apple-app-site-association` — Universal Links на `/m/*` |
| `HOLO_APP_ANDROID_PACKAGE` | `/.well-known/assetlinks.json`, «Открыть в приложении» (intent с откатом в Play) |
| `HOLO_APP_ANDROID_URL` | кнопка Google Play |
| `HOLO_APP_ANDROID_SHA256` | отпечатки сертификата подписи (через запятую) для assetlinks |

Приложение со своей стороны: Associated Domains `applinks:<домен>` (iOS), `intent-filter autoVerify` на `https://<домен>/m/`
(Android). Открыли ссылку → токен из пути → `GET /api/v1/bundles/<токен>/manifest.json` → сразу AR.
Ссылка с реферальным кодом (`/?ref=<код>`, 📐) — передать код в `POST /api/v2/accounts` при первом запуске
(отложенная ссылка через магазин — `09`).
