# holo-messenger

Holographic video messages you open by link. The sender records a short clip on a phone, a GPU server cuts the person out and estimates depth, and the recipient opens the link and sees the clip as a 2.5D "hologram" standing on a small projector, in AR on Android or in a plain 3D viewer elsewhere.

This is a working prototype, not a product. It was built with Claude Code as the coding agent, working from specs and acceptance criteria I wrote (`docs/`), with my review and testing on real phones.

## How it works

1. **Capture.** The web page records a round clip with sound (up to 30 s) and sends it to the server with the chosen mode, effect and framing.
2. **Normalise.** The worker checks the upload with ffprobe, decodes it with input limits, strips metadata (including GPS tags) and re-encodes it to 30 fps, 512×910.
3. **Segment.** RobustVideoMatting produces a per-frame alpha mask. Framing can narrow it to the head or the waist up (YuNet face detector or the silhouette's neck), or switch to an object in the middle of the frame (GrabCut, no GPU).
4. **Depth.** Sapiens depth (0.3B, 0.6B or 1B depending on the quality level) produces a per-frame depth map inside the mask.
5. **Pack.** ffmpeg stacks colour, alpha and depth side by side into one H.264 video (the atlas) and writes a small JSON manifest with geometry, effect parameters, audio and playback settings.
6. **View.** The viewer at `/m/<token>` loads the manifest and the atlas into three.js. A vertex shader displaces a grid by the depth tile, so the person gets relief. There is no skeleton and no mesh reconstruction. The effect (hologram, ghost, VHS, ice, fire and others) is applied in the shader at view time, so the stored file does not depend on it, and new effects work on old messages.

Without the model weights the server falls back to stubs (a round mask and an "inflated" depth), so the whole path runs on any machine.

## Features

- Recording page with a studio: preview through the same shader the recipient uses, 14 effect presets with their own sliders, flat or volumetric mode, shapes for flat messages (silhouette, circle, heart, star and more), relief strength, message lifetime (once, 7 or 30 days).
- Viewer with a projector, spatial audio and a playback panel. On Android Chrome it starts a WebXR AR session: hit-test placement, anchors, optional depth sensing for occlusion and a "touch glitch" where real objects meet the hologram, and recording a video from inside AR (Raw Camera Access).
- Link preview cards (Open Graph image), QR codes, share text.
- Anonymous accounts with nicknames, friends, direct and group chats, one-time holograms in chats, reactions, typing indicator, reports and an admin page for them, account deletion and transfer to a new phone.
- Server-side entitlements, promo codes and referrals, with a fake store verifier for development. Push delivery is groundwork only.
- A browser emulator of the planned mobile app (`/emu.html`) running against the real API.
- Job queue with per-address limits. External GPU workers can pull jobs over an authenticated internal API, so capacity grows by starting another worker.
- UI strings in 23 languages.

## Layout

```
src/server/    Express API: messages, bundles, accounts, social, limits, queue, internal worker API
src/worker/    pipeline: ffmpeg normalisation, providers (models or stubs), atlas and manifest, bundle validator
src/client/    pages built with Vite: sender and studio, viewer (AR, 3D, camera mode), app, emulator, admin
src/shared/    manifest format, effects, qualities, limits shared by server and client
models/        holo_models.py: RVM, Sapiens, YuNet and GrabCut, called by the worker as a subprocess
scripts/       dev certificate, external worker, public tunnel, measurements, test fixtures
tests/         unit and API tests, model tests, browser e2e tests
docs/          specs: scope, architecture, bundle format, processing, viewer, effects, API, security (mostly in Russian)
```

## Running it

You need Node.js (20.12 or newer, the server uses `process.loadEnvFile`), ffmpeg and openssl. Camera and WebXR only work in a secure context, so the server always runs on HTTPS and the address that goes into links must be one the phone can reach, never `localhost`.

```bash
npm install
npm run certs        # self-signed certificate for the machine's LAN address, in ./certs
npm run dev          # builds the pages, then starts API + in-process worker on https://<LAN address>:8443
```

Open `https://<LAN address>:8443` on a phone in the same network and accept or install `certs/cert.pem`. To reach it from outside the home network:

```bash
npm run public       # ngrok if configured, otherwise a Cloudflare quick tunnel; links and QR use the public address
```

Settings come from environment variables or a `.env` file (`HOLO_PUBLIC_BASE_URL`, `HOLO_PORT`, `HOLO_STORAGE`, limits and so on; see `src/server/config.ts`).

**Real models.** Put the weights into `models/weights/` and create a Python environment in `models/.venv` with PyTorch (CUDA), NumPy and OpenCV. The files the code looks for:

- `rvm_mobilenetv3_fp32.torchscript` (RobustVideoMatting)
- `sapiens_0.3b_render_people_epoch_100_torchscript.pt2`, plus the 0.6B and 1B files for higher qualities (Sapiens depth)
- `face_detection_yunet_2023mar.onnx` (OpenCV YuNet)

When the weights are present the server uses them automatically. If CUDA is unavailable or the GPU is busy, the job falls back to the stubs.

**External GPU worker** on another machine:

```bash
# on the server: HOLO_WORKER_TOKENS=<token of 24+ characters>
HOLO_SERVER_URL=https://server HOLO_WORKER_TOKEN=<token> npx tsx scripts/worker.ts
```

## Tests

```bash
npm test             # unit and API tests (vitest), 180 cases
npm run test:e2e     # 88 browser e2e tests in headless Chrome with fake camera and mic (see tests/e2e/browser.ts)
npm run test:models  # 12 tests of the real models on the GPU (needs weights)
npm run typecheck
npm run measure      # bundle size and processing time for a fixture
```

The unit suite builds on the pages, so run `npm run certs` and `npm run build` first. A few account tests ask for a quality that needs the model weights and fail with 422 without them.

## Status and limitations

- **Prototype.** Storage is JSON files on disk; there is no database, no deployment setup, and the mobile app exists only as the browser emulator.
- **AR was tested on an Android phone** (Chrome, WebXR): placement, anchors, the panel in AR and recording from AR. Depth occlusion was built against the WebXR depth API and checked in the browser with a simulated depth map.
- **iPhone does not work properly.** Safari has no WebXR AR. There is a fallback "camera mode" (rear camera as background, hologram held by the gyroscope, 3DoF), but it did not work on the real iPhones it was tried on.
- **No upload moderation.** `HOLO_MODERATION` is read from the config but nothing uses it. There are user reports and an admin page, and per-address rate limits, but anyone who has the address can upload videos. Do not expose it publicly as is.
- Store purchase verification and push delivery are stubs without real store keys.
- Docs and the development journal (`.night/`) are mostly in Russian. The code and comments are in English.

## Tech stack

TypeScript, Node.js, Express 5, three.js, WebXR, Vite, Vitest, Playwright (Chrome for e2e), ffmpeg/ffprobe, Python with PyTorch and OpenCV for the models.

## Licenses

The repository has no license file yet. The models it is built around are not free for commercial use:

- **RobustVideoMatting** is GPL-3.0.
- **Sapiens** (Meta) depth models are CC-BY-NC-4.0, non-commercial only.

Both are fine for a demo and would have to be replaced before any commercial use. Weights are not included in the repository. YuNet (OpenCV) is MIT. Third-party npm packages keep their own licenses.
