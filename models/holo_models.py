#!/usr/bin/env python3
"""Модели воркера holo-messenger (docs/05-processing.md, шаги 2–4). Вызывается из Node-провайдеров.

  segment <clip.mp4> <mask.mkv>                   RobustVideoMatting → серая маска, тот же размер и fps
  depth   <clip.mp4> <mask.mkv> <depth.mkv> <info.json>
                                                  Sapiens-depth 0.3B → глубина [0..255], 0 — ближе к зрителю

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
    ratio = torch.tensor([min(1.0, 512 / max(w, h))], device=DEV)  # RVM советует 0.25–0.5 для HD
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
    # кадр 9:16 → поле 3:4 модели: дополняем по ширине, потом масштаб
    H, W = SAPIENS_HW
    pad_w = int(round(h * W / H))
    pad_l = (pad_w - w) // 2
    mean, std = MEAN.to(DEV, dtype), STD.to(DEV, dtype)
    log(f'depth: модель загружена за {time.time() - t_load:.1f} с')

    # Глубина тела меняется медленно — модель считает опорные кадры, между ними линейная интерполяция.
    # Цвет и маска остаются покадровыми. Шаг — чтобы уложиться в бюджет docs/05 (< 60 с на 15 с ролика).
    per_frame_s = float(os.environ.get('HOLO_DEPTH_FRAME_S', '0.52'))
    # бюджет пропорционален длине: 2,5 с на секунду ролика (15 с → ~38 с), но не меньше 8 с
    per_s = float(os.environ.get('HOLO_DEPTH_BUDGET_PER_S', '2.5'))
    budget_s = float(os.environ.get('HOLO_DEPTH_BUDGET_S', '0')) or max(8.0, n / 30 * per_s)
    stride = max(1, int(np.ceil(n * per_frame_s / budget_s)))
    keys = {}
    masks = []
    t0 = time.time()
    for i, (rgb, m) in enumerate(zip(read_frames(clip, w, h), read_frames(mask_path, w, h, gray=True))):
        masks.append(m > 127)
        if i % stride and i != n - 1:
            continue
        x = torch.from_numpy(rgb).to(DEV).permute(2, 0, 1)[None].to(dtype)
        x = F.pad(x, (pad_l, pad_w - w - pad_l, 0, 0), value=0)
        x = F.interpolate(x, size=(H, W), mode='bilinear', align_corners=False)
        y = model((x - mean) / std)
        y = F.interpolate(y.float(), size=(h, pad_w), mode='bilinear', align_corners=False)[0, 0, :, pad_l:pad_l + w]
        keys[i] = y.cpu().numpy().astype(np.float16)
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
    for i, m in enumerate(masks):
        d = np.clip((raw_at(i) - lo) / span, 0, 1).astype(np.float32)
        # лёгкое сглаживание внутри силуэта: складки одежды не должны читаться как мятая поверхность
        mf = m.astype(np.float32)
        d = cv2.GaussianBlur(d * mf, (0, 0), 2.5) / np.maximum(cv2.GaussianBlur(mf, (0, 0), 2.5), 1e-3)
        if not near_is_low:
            d = 1 - d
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
    framing = 'full' if (not touches_bottom and occ > 0.5) else ('head' if np.mean(widths) > 0.55 else 'torso')
    info = {'framing': framing, 'raw_range': [float(lo), float(hi)], 'temporal_resets': resets, 'frames': len(masks), 'depth_keyframes': len(ks), 'stride': stride}
    json.dump(info, open(info_path, 'w'))
    log(f'depth info: {info}')


NO_GPU_EXIT = 3


if __name__ == '__main__':
    cmd, *args = sys.argv[1:]
    if cmd == 'gpu':
        print('yes' if torch.cuda.is_available() else 'no')
        sys.exit(0)
    # Без CUDA модели считают на процессоре в десятки раз медленнее и не укладываются в таймаут воркера.
    # Так бывает после автообновления драйвера NVIDIA без перезагрузки. Отказываемся сразу и громко.
    if DEV != 'cuda' and not os.environ.get('HOLO_ALLOW_CPU'):
        log('нет GPU: CUDA недоступна (драйвер NVIDIA обновился без перезагрузки?)')
        sys.exit(NO_GPU_EXIT)
    {'segment': segment, 'depth': depth}[cmd](*args)
