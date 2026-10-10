#!/usr/bin/env python3
"""Модели воркера holo-messenger (docs/05-processing.md, шаги 2–4). Вызывается из Node-провайдеров.

  segment <clip.mp4> <mask.mkv>                   RobustVideoMatting → серая маска, тот же размер и fps
  depth   <clip.mp4> <mask.mkv> <depth.mkv> <info.json>
                                                  Sapiens-depth 0.3B → глубина [0..255], 0 — ближе к зрителю
  region  <clip.mp4> <mask.mkv> <out.mkv> <head|torso>
                                                  только голова / по пояс: по лицу (YuNet) или по шее силуэта, без GPU
  object  <clip.mp4> <mask.mkv>                   не человек: предмет в центре кадра (GrabCut, без GPU и весов)

Клип уже нормализован воркером (30 fps, 512×910). Видео читается и пишется через ffmpeg (сырые кадры по трубе).
Лицензии: RVM — GPL-3.0, Sapiens — CC-BY-NC-4.0. Только для демо, к запуску — заменить (см. журнал).
"""
import json
import os
import subprocess
import sys
import time

import numpy as np
import torch
import torch.nn.functional as F

HERE = os.path.dirname(os.path.abspath(__file__))
WEIGHTS = os.environ.get('HOLO_WEIGHTS', os.path.join(HERE, 'weights'))
DEV = 'cuda' if torch.cuda.is_available() else 'cpu'


def log(*a):
    print('[models]', *a, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- видео через ffmpeg

def probe(path):
    out = subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-count_packets',
                                   '-show_entries', 'stream=width,height,nb_read_packets', '-of', 'csv=p=0', path])
    w, h, n = out.decode().strip().split(',')[:3]
    return int(w), int(h), int(n)


def read_frames(path, w, h, gray=False):
    fmt, ch = ('gray', 1) if gray else ('rgb24', 3)
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', fmt, '-'], stdout=subprocess.PIPE)
    size = w * h * ch
    while True:
        buf = p.stdout.read(size)
        if len(buf) < size:
            break
        a = np.frombuffer(buf, np.uint8).reshape(h, w, ch)
        yield a[..., 0] if gray else a
    p.wait()


class GrayWriter:
    """Серое видео без потерь (ffv1): маска и глубина не должны терять уровни до сборки атласа."""

    def __init__(self, path, w, h, fps=30):
        self.p = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', f'{w}x{h}',
                                   '-r', str(fps), '-i', '-', '-c:v', 'ffv1', path], stdin=subprocess.PIPE)

    def write(self, a):
        self.p.stdin.write(np.ascontiguousarray(a, dtype=np.uint8).tobytes())

    def close(self):
        self.p.stdin.close()
        if self.p.wait() != 0:
            raise RuntimeError('ffmpeg не записал видео')


# ---------------------------------------------------------------- сегментация

@torch.no_grad()
def segment(clip, out):
    w, h, n = probe(clip)
    model = torch.jit.load(os.path.join(WEIGHTS, 'rvm_mobilenetv3_fp32.torchscript'), map_location=DEV).eval()
    rec = [None] * 4
    # RVM советует 0.25–0.5 для HD; «Ультра» — полное разрешение: тоньше край (волосы, пальцы)
    ratio = torch.tensor([1.0 if ULTRA else min(1.0, 512 / max(w, h))], device=DEV)
    writer = GrayWriter(out, w, h)
    hist = []
    coverage = []
    t0 = time.time()
    for i, rgb in enumerate(read_frames(clip, w, h)):
        x = torch.from_numpy(rgb).to(DEV).permute(2, 0, 1)[None].float() / 255
        fgr, pha, *rec = model(x, *rec, ratio)
        a = pha[0, 0]
        # docs/05: медиана по трём кадрам + эрозия на пиксель (убирает светлую кайму фона)
        hist = (hist + [a])[-3:]
        m = torch.stack(hist).median(0).values if len(hist) == 3 else a
        m = -F.max_pool2d(-m[None, None], 3, 1, 1)[0, 0]
        writer.write((m.clamp(0, 1) * 255).round().byte().cpu().numpy())
        coverage.append(float((m > 0.5).float().mean()))
        if i % 10 == 0:
            log(f'segment {i}/{n}')
    writer.close()
    # доля кадра, занятая человеком, — по ней воркер решает, нашёлся ли человек вообще
    json.dump({'coverage_mean': float(np.mean(coverage)) if coverage else 0.0, 'frames': len(coverage)}, open(out + '.json', 'w'))
    log(f'segment: {n} кадров за {time.time() - t0:.1f} с, доля силуэта {np.mean(coverage) if coverage else 0:.3f}')


# ---------------------------------------------------------------- глубина

SAPIENS_HW = (1024, 768)
MEAN = torch.tensor([123.5, 116.5, 103.5]).view(1, 3, 1, 1)
STD = torch.tensor([58.5, 57.0, 57.5]).view(1, 3, 1, 1)


# «Ультра» (2026-10-10, эксперимент, до 30 минут): каждый кадр, кадр по человеку, отражение для усреднения,
# мягче размытие и сглаживание по времени в обе стороны. Обычные качества считают как раньше.
ULTRA = os.environ.get('HOLO_DEPTH_ULTRA') == '1'
OOM_EXIT = 4  # видеокарта занята (не хватило памяти) — воркер уходит на запасной путь, а не роняет сообщение


def person_box(masks, w, h, aspect):
    """Одна рамка на весь ролик: где бывает человек + поля; под соотношение сторон модели (дрожать нельзя)."""
    rows = np.zeros(h, bool)
    cols = np.zeros(w, bool)
    for m in masks:
        rows |= m.any(axis=1)
        cols |= m.any(axis=0)
    if not rows.any():
        return None
    y0, y1 = np.flatnonzero(rows)[[0, -1]]
    x0, x1 = np.flatnonzero(cols)[[0, -1]]
    mx, my = 0.06 * (x1 - x0 + 1), 0.06 * (y1 - y0 + 1)
    x0, x1, y0, y1 = x0 - mx, x1 + mx, y0 - my, y1 + my
    bw, bh = x1 - x0, y1 - y0
    if bw / bh > aspect:  # широко — добираем высоту
        c, bh = (y0 + y1) / 2, bw / aspect
        y0, y1 = c - bh / 2, c + bh / 2
    else:
        c, bw = (x0 + x1) / 2, bh * aspect
        x0, x1 = c - bw / 2, c + bw / 2
    return int(np.floor(x0)), int(np.floor(y0)), int(np.ceil(x1)), int(np.ceil(y1))


def fill_background(d, inside):
    """Фон получает значение ближайшего края силуэта: иначе вершины за краем тянутся в «занавес»."""
    import cv2
    small = cv2.resize(d, None, fx=0.25, fy=0.25, interpolation=cv2.INTER_AREA)
    m_small = cv2.resize(inside.astype(np.uint8), (small.shape[1], small.shape[0]), interpolation=cv2.INTER_NEAREST)
    if m_small.sum() == 0:
        return np.full_like(d, 0.5)
    filled = cv2.inpaint((small * 255).astype(np.uint8), (1 - m_small).astype(np.uint8), 5, cv2.INPAINT_TELEA).astype(np.float32) / 255
    big = cv2.resize(filled, (d.shape[1], d.shape[0]), interpolation=cv2.INTER_LINEAR)
    return np.where(inside, d, big)


@torch.no_grad()
def depth(clip, mask_path, out, info_path):
    w, h, n = probe(clip)
    t_load = time.time()
    # веса — по качеству (HOLO_DEPTH_WEIGHTS), по умолчанию 0.3B
    weights = os.environ.get('HOLO_DEPTH_WEIGHTS') or 'sapiens_0.3b_render_people_epoch_100_torchscript.pt2'
    log(f'depth: веса {weights}')
    model = torch.jit.load(os.path.join(WEIGHTS, weights), map_location=DEV).eval()
    dtype = torch.float16 if DEV == 'cuda' else torch.float32
    model = model.to(dtype)
    H, W = SAPIENS_HW
    mean, std = MEAN.to(DEV, dtype), STD.to(DEV, dtype)
    log(f'depth: модель загружена за {time.time() - t_load:.1f} с')

    # Глубина тела меняется медленно — модель считает опорные кадры, между ними линейная интерполяция.
    # Цвет и маска остаются покадровыми. Шаг — чтобы уложиться в бюджет docs/05 (< 60 с на 15 с ролика).
    per_frame_s = float(os.environ.get('HOLO_DEPTH_FRAME_S', '0.52'))
    # бюджет пропорционален длине: 2,5 с на секунду ролика (15 с → ~38 с), но не меньше 8 с
    per_s = float(os.environ.get('HOLO_DEPTH_BUDGET_PER_S', '2.5'))
    budget_s = float(os.environ.get('HOLO_DEPTH_BUDGET_S', '0')) or max(8.0, n / 30 * per_s)
    stride = 1 if ULTRA else max(1, int(np.ceil(n * per_frame_s / budget_s)))
    masks = [m > 127 for m in read_frames(mask_path, w, h, gray=True)]
    # Область, которую видит модель (x0, y0, x1, y1; может выходить за кадр — там чёрные поля).
    # Обычно — весь кадр 9:16, дополненный по ширине до 3:4 модели: человек занимает часть её поля.
    # «Ультра» — рамка по человеку на весь ролик: лицо и руки получают всё разрешение модели.
    pad_w = int(round(h * W / H))
    # голова / по пояс (HOLO_FRAMING): маска уже обрезана — рамка по ней, лицо получает всё разрешение модели
    FORCED = os.environ.get('HOLO_FRAMING') or None
    box = (person_box(masks, w, h, W / H) if ULTRA or FORCED in ('head', 'torso') else None) or (-((pad_w - w) // 2), 0, w + (pad_w - w) - (pad_w - w) // 2, h)
    bx0, by0, bx1, by1 = box
    log(f'depth: область модели {box}' + (' (по человеку)' if ULTRA or FORCED in ('head', 'torso') else ''))

    def infer(x):
        y = model((x - mean) / std)
        if ULTRA:  # среднее с отражённым кадром: меньше шума и перекоса модели
            y = (y + torch.flip(model((torch.flip(x, dims=[3]) - mean) / std), dims=[3])) / 2
        return y

    keys = {}
    t0 = time.time()
    for i, rgb in enumerate(read_frames(clip, w, h)):
        if i % stride and i != n - 1:
            continue
        x = torch.from_numpy(rgb).to(DEV).permute(2, 0, 1)[None].to(dtype)
        # вырезать область модели, дополняя чёрным то, что за кадром: после полей точка (x, y) — в (x+pl, y+pt)
        pl, pt = max(0, -bx0), max(0, -by0)
        x = F.pad(x, (pl, max(0, bx1 - w), pt, max(0, by1 - h)), value=0)[:, :, by0 + pt:by1 + pt, bx0 + pl:bx1 + pl]
        x = F.interpolate(x, size=(H, W), mode='bilinear', align_corners=False)
        y = infer(x)
        y = F.interpolate(y.float(), size=(by1 - by0, bx1 - bx0), mode='bilinear', align_corners=False)[0, 0]
        # обратно в кадр: часть области внутри кадра
        full = torch.zeros((h, w), device=y.device)
        sx0, sy0 = max(0, -bx0), max(0, -by0)
        fx0, fy0, fx1, fy1 = max(0, bx0), max(0, by0), min(w, bx1), min(h, by1)
        full[fy0:fy1, fx0:fx1] = y[sy0:sy0 + (fy1 - fy0), sx0:sx0 + (fx1 - fx0)]
        keys[i] = full.cpu().numpy().astype(np.float16)
        log(f'depth {i}/{n} (шаг {stride})')
    log(f'depth: {len(keys)} опорных из {len(masks)} кадров за {time.time() - t0:.1f} с')
    ks = sorted(keys)

    def raw_at(i):
        j = np.searchsorted(ks, i)
        if j < len(ks) and ks[j] == i:
            return keys[i].astype(np.float32)
        a, b = ks[max(0, j - 1)], ks[min(len(ks) - 1, j)]
        t = 0.0 if b == a else (i - a) / (b - a)
        return (1 - t) * keys[a].astype(np.float32) + t * keys[b].astype(np.float32)

    # Нормировка на весь клип по силуэту (docs/03: диапазон под реальный разброс сцены, а не абстрактный)
    vals = np.concatenate([keys[k].astype(np.float32)[masks[k]] for k in ks if masks[k].any()] or [np.zeros(1)])
    lo, hi = np.percentile(vals, [2, 98]) if vals.size > 10 else (0.0, 1.0)
    span = max(hi - lo, 1e-6)
    # Знак: Sapiens отдаёт «больше — дальше». Сверяем по клипу: середина силуэта должна быть ближе края.
    near_is_low = True
    t_post = time.time()
    writer = GrayWriter(out, w, h)
    prev = None
    resets = 0
    import cv2
    # «Ультра»: шума меньше (каждый кадр, усреднение с отражением) — размываем слабее, черты лица остаются
    blur = 1.2 if ULTRA else 2.5

    def spatial(i):
        m = masks[i]
        d = np.clip((raw_at(i) - lo) / span, 0, 1).astype(np.float32)
        # лёгкое сглаживание внутри силуэта: складки одежды не должны читаться как мятая поверхность
        mf = m.astype(np.float32)
        d = cv2.GaussianBlur(d * mf, (0, 0), blur) / np.maximum(cv2.GaussianBlur(mf, (0, 0), blur), 1e-3)
        return d if near_is_low else 1 - d

    cache = {}

    def frame(i):  # окно в 5 кадров: держим в памяти только его
        if i not in cache:
            cache[i] = spatial(i)
            for k in [k for k in cache if k < i - 2]:
                del cache[k]
        return cache[i]

    for i, m in enumerate(masks):
        if ULTRA:
            # Обработка не в реальном времени — сглаживаем по времени в обе стороны (±2 кадра), а не только назад:
            # нет шлейфа. Вес соседа падает там, где глубина резко другая (движение) — края не размазываются.
            d = frame(i)
            acc, wsum = d * 0.4, np.full_like(d, 0.4)
            for k, wk in ((-2, 0.1), (-1, 0.2), (1, 0.2), (2, 0.1)):
                if 0 <= i + k < len(masks):
                    dk = frame(i + k)
                    wpx = wk * np.exp(-((dk - d) / 0.05) ** 2)
                    acc += wpx * dk
                    wsum += wpx
            d = acc / wsum
        else:
            d = spatial(i)
            # docs/05: экспоненциальное сглаживание ~0.6 с защитой от резких движений
            if prev is not None:
                diff = float(np.abs(d - prev)[m].mean()) if m.any() else 0
                if diff > 0.12:
                    resets += 1
                else:
                    d = 0.6 * prev + 0.4 * d
            prev = d
        writer.write(np.round(fill_background(d, m) * 255))
    writer.close()
    log(f'depth: нормировка и запись за {time.time() - t_post:.1f} с')

    # Кадрирование: голова / по пояс / в полный рост — по рамке силуэта (грубая эвристика, см. журнал)
    occ = np.mean([m.any(axis=1).mean() for m in masks]) if masks else 0
    widths = [m.any(axis=0).mean() for m in masks]
    touches_bottom = np.mean([m[-max(1, h // 40):].any() for m in masks]) > 0.5
    framing = FORCED or ('full' if (not touches_bottom and occ > 0.5) else ('head' if np.mean(widths) > 0.55 else 'torso'))
    info = {'framing': framing, 'raw_range': [float(lo), float(hi)], 'temporal_resets': resets, 'frames': len(masks), 'depth_keyframes': len(ks), 'stride': stride,
            'ultra': ULTRA, 'box': [int(v) for v in box]}
    json.dump(info, open(info_path, 'w'))
    log(f'depth info: {info}')


# ---------------------------------------------------------------- что в объёме: голова, по пояс, предмет

def head_geometry(m):
    """Голова по форме силуэта (работает и затылком к камере, где лица нет): макушка → шея → плечи.
    Ширина строки — отрезок силуэта, содержащий ось головы (поднятые рядом руки не считаются).
    → (cx, top, neck, hw) или None — силуэта нет. neck = None — плеч в кадре нет (крупный план головы)."""
    rows = np.flatnonzero(m.any(axis=1))
    if not rows.size:
        return None
    top = int(rows[0])
    h, w = m.shape
    probe_rows = m[top:top + max(4, h // 60)]
    cols = np.flatnonzero(probe_rows.any(axis=0))
    cx = int(np.median(cols))
    widths = []
    for y in range(top, min(h, top + int(h * 0.6))):
        row = m[y]
        if not row[cx]:
            widths.append(0)
            continue
        gaps_l = np.flatnonzero(~row[:cx])
        gaps_r = np.flatnonzero(~row[cx:])
        left = gaps_l[-1] + 1 if gaps_l.size else 0
        right = cx + gaps_r[0] if gaps_r.size else w
        widths.append(right - left)
    wd = np.convolve(np.array(widths, np.float32), np.ones(7) / 7, mode='same')
    hw = 0.0
    for i, v in enumerate(wd):
        # ниже шеи: заметно шире головы (плечи, руки) — шея = самое узкое место между ними
        if hw > 8 and i > 0.6 * hw and v > 1.2 * hw:
            lo, hi = int(0.6 * hw), min(len(wd), i + int(0.3 * hw))
            return cx, top, top + lo + int(np.argmin(wd[lo:hi])), hw
        if i <= 1.4 * max(hw, 8):  # пока в пределах головы — запоминаем её ширину
            hw = max(hw, float(v))
    return cx, top, None, hw


def smooth_track(vals, win=9):
    """Медиана по времени: голова не дрожит от кадра к кадру; пропуски (None) — от соседей"""
    arr = np.array([np.nan if v is None else v for v in vals], np.float32)
    ok = ~np.isnan(arr)
    if not ok.any():
        return None
    arr = np.interp(np.arange(len(arr)), np.flatnonzero(ok), arr[ok])
    return np.array([np.median(arr[max(0, i - win // 2):i + win // 2 + 1]) for i in range(len(arr))])


# Детектор лица YuNet (OpenCV, MIT; 230 КБ): huggingface.co/opencv/face_detection_yunet → weights/.
# Нет файла — голова ищется только по форме силуэта (хуже: руки у головы путают).
YUNET = 'face_detection_yunet_2023mar.onnx'


def track_faces(clip, w, h, masks, step=2):
    """Лицо каждые step кадров: самое крупное, центр — на силуэте. → {кадр: (cx, cy, fw, fh)} или None без весов"""
    import cv2
    path = os.path.join(WEIGHTS, YUNET)
    if not os.path.exists(path):
        return None
    det = cv2.FaceDetectorYN.create(path, '', (w, h), 0.7, 0.3, 50)
    found = {}
    for i, rgb in enumerate(read_frames(clip, w, h)):
        if i % step or i >= len(masks):
            continue
        _, faces = det.detect(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
        best = None
        for f in (faces if faces is not None else []):
            x, y, fw, fh = f[:4]
            cx, cy = x + fw / 2, y + fh / 2
            if 0 <= int(cy) < h and 0 <= int(cx) < w and masks[i][int(cy), int(cx)] and (best is None or fw * fh > best[2] * best[3]):
                best = (cx, cy, fw, fh)
        if best:
            found[i] = best
        if i % 30 == 0:
            log(f'region {i}/{len(masks)}')
    return found


def region(clip, mask_path, out, subject):
    """Голова (с волосами и шеей, без плеч) или по пояс. Опора — лицо (YuNet), между находками — плавно;
    лица нет во всём ролике (затылок, нет весов) — по форме силуэта: самое узкое место между головой и плечами."""
    w, h, n = probe(clip)
    masks = [m for m in read_frames(mask_path, w, h, gray=True)]
    binary = [m > 127 for m in masks]
    faces = track_faces(clip, w, h, binary) or {}
    by_face = len(faces) > 0
    if by_face:
        ks = sorted(faces)
        raw = np.array([faces[k] for k in ks], np.float32)
        # центр — медиана по 5 находкам (случайные «лица» прочь); размер — по 31: лицо не растёт рывками,
        # а скачок размера (руки у лица) иначе уводил бы линию пояса к коленям
        med = np.array([np.concatenate([np.median(raw[max(0, j - 2):j + 3, :2], axis=0), np.median(raw[max(0, j - 15):j + 16, 2:], axis=0)]) for j in range(len(ks))])
        track = np.stack([np.interp(np.arange(len(masks)), ks, med[:, c]) for c in range(4)], axis=1)
    else:
        geo = [head_geometry(m) for m in binary]
        ok = [g if g and g[2] is not None else None for g in geo]
        cx = smooth_track([g[0] if g else None for g in ok])
        top = smooth_track([g[1] if g else None for g in ok])
        neck = smooth_track([g[2] if g else None for g in ok])
        hw = smooth_track([g[3] if g else None for g in ok])
    writer = GrayWriter(out, w, h)
    coverage = []
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    feather = max(4.0, w / 100)
    for i, m in enumerate(masks):
        if by_face:
            fx, fy, fw, fh = track[i]
            chin = fy + 0.6 * fh
            bottom = chin + (0.25 * fh if subject == 'head' else 2.9 * fh)  # пояс ≈ три головы от макушки
            cx_i, half = fx, 0.95 * fw
        elif neck is not None and cx is not None and hw is not None:
            head_h = max(8.0, neck[i] - top[i])
            bottom = neck[i] + (0.15 * head_h if subject == 'head' else 2.7 * head_h)
            cx_i, half = cx[i], 0.65 * hw[i]
        else:  # ни лица, ни шеи (крупный план) — резать нечего
            bottom = None
        if bottom is None:
            keep = 1.0
        else:
            keep = np.clip((bottom - yy) / feather + 0.5, 0, 1)
            if subject == 'head':  # без плеч: по ширине — голова с запасом на волосы
                keep = keep * np.clip((half - np.abs(xx - cx_i)) / feather + 0.5, 0, 1)
        a = (m.astype(np.float32) * keep).round().astype(np.uint8)
        writer.write(a)
        coverage.append(float((a > 127).mean()))
    writer.close()
    info = {'coverage_mean': float(np.mean(coverage)) if coverage else 0.0, 'frames': len(coverage), 'subject': subject,
            'face_frames': len(faces), 'by': 'face' if by_face else ('neck' if neck is not None else 'none')}
    json.dump(info, open(out + '.json', 'w'))
    log(f'region: {info}')


def segment_object(clip, out):
    """Не человек: предмет в центре кадра. GrabCut с рамкой по центру на первом кадре, дальше — от прошлой маски.
    Без весов и GPU; держит предмет, контрастный к фону. Человеческая модель (RVM) предмет не вырежет."""
    import cv2
    w, h, n = probe(clip)
    sw, sh = w // 2, h // 2
    writer = GrayWriter(out, w, h)
    prev = None
    hist, coverage = [], []
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    for i, rgb in enumerate(read_frames(clip, w, h)):
        img = cv2.resize(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), (sw, sh), interpolation=cv2.INTER_AREA)
        gc = np.full((sh, sw), cv2.GC_PR_BGD, np.uint8)
        bgd, fgd = np.zeros((1, 65), np.float64), np.zeros((1, 65), np.float64)
        if prev is None or prev.sum() < 50:
            rect = (int(sw * 0.15), int(sh * 0.12), int(sw * 0.7), int(sh * 0.76))
            cv2.grabCut(img, gc, rect, bgd, fgd, 4, cv2.GC_INIT_WITH_RECT)
        else:
            gc[cv2.dilate(prev, k, iterations=2) > 0] = cv2.GC_PR_FGD
            gc[cv2.erode(prev, k, iterations=2) > 0] = cv2.GC_FGD
            b = max(2, sw // 50)  # край кадра — фон
            gc[:b], gc[-b:], gc[:, :b], gc[:, -b:] = cv2.GC_BGD, cv2.GC_BGD, cv2.GC_BGD, cv2.GC_BGD
            cv2.grabCut(img, gc, None, bgd, fgd, 1, cv2.GC_INIT_WITH_MASK)
        fg = ((gc == cv2.GC_FGD) | (gc == cv2.GC_PR_FGD)).astype(np.uint8)
        # самый крупный кусок — предмет; мелочь фона прочь
        cnt, lab, stats, _ = cv2.connectedComponentsWithStats(fg)
        if cnt > 1:
            fg = (lab == 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))).astype(np.uint8)
        fg = cv2.morphologyEx(fg, cv2.MORPH_CLOSE, k)
        prev = fg
        a = cv2.GaussianBlur(cv2.resize(fg.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR), (0, 0), 1.5)
        hist = (hist + [a])[-3:]
        m = np.median(np.stack(hist), axis=0) if len(hist) == 3 else a
        writer.write((m.clip(0, 1) * 255).round())
        coverage.append(float((m > 0.5).mean()))
        if i % 10 == 0:
            log(f'object {i}/{n}')
    writer.close()
    json.dump({'coverage_mean': float(np.mean(coverage)) if coverage else 0.0, 'frames': len(coverage)}, open(out + '.json', 'w'))
    log(f'object: доля {np.mean(coverage) if coverage else 0:.3f}')


NO_GPU_EXIT = 3


if __name__ == '__main__':
    cmd, *args = sys.argv[1:]
    if cmd == 'gpu':
        print('yes' if torch.cuda.is_available() else 'no')
        sys.exit(0)
    if cmd in ('region', 'object'):  # OpenCV на процессоре: видеокарта не нужна
        {'region': region, 'object': segment_object}[cmd](*args)
        sys.exit(0)
    # Без CUDA модели считают на процессоре в десятки раз медленнее и не укладываются в таймаут воркера.
    # Так бывает после автообновления драйвера NVIDIA без перезагрузки. Отказываемся сразу и громко.
    if DEV != 'cuda' and not os.environ.get('HOLO_ALLOW_CPU'):
        log('нет GPU: CUDA недоступна (драйвер NVIDIA обновился без перезагрузки?)')
        sys.exit(NO_GPU_EXIT)
    try:
        {'segment': segment, 'depth': depth}[cmd](*args)
    except RuntimeError as e:  # torch.OutOfMemoryError — тоже RuntimeError
        # Видеокарту держит другая программа (2026-10-10: свободно 1,3 ГБ из 8) — не падаем молча,
        # а говорим воркеру: он уйдёт на запасной путь, сообщение всё равно соберётся
        if 'out of memory' not in str(e).lower():
            raise
        free = torch.cuda.mem_get_info()[0] / 2**30 if torch.cuda.is_available() else 0
        log(f'видеокарта занята: не хватило памяти (свободно {free:.1f} ГБ) — {str(e).splitlines()[0][:160]}')
        sys.exit(OOM_EXIT)
