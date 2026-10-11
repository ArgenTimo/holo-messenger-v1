#!/usr/bin/env python3
"""holo-messenger worker models (docs/05-processing.md, steps 2–4). Called from the Node providers.

  segment <clip.mp4> <mask.mkv>                   RobustVideoMatting → grayscale mask, same size and fps
  depth   <clip.mp4> <mask.mkv> <depth.mkv> <info.json>
                                                  Sapiens-depth 0.3B → depth [0..255], 0 = closest to the viewer
  region  <clip.mp4> <mask.mkv> <out.mkv> <head|torso>
                                                  head only / waist up: cut by the face (YuNet) or the silhouette's neck, no GPU
  object  <clip.mp4> <mask.mkv>                   not a person: an object in the middle of the frame (GrabCut, no GPU or weights)

The clip is already normalized by the worker (30 fps, 512×910). Video is read and written through ffmpeg (raw frames over a pipe).
Licenses: RVM — GPL-3.0, Sapiens — CC-BY-NC-4.0. Demo only; replace before launch (see the journal).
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


# ---------------------------------------------------------------- video through ffmpeg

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
    """Lossless grayscale video (ffv1): mask and depth must not lose levels before the atlas is assembled."""

    def __init__(self, path, w, h, fps=30):
        self.p = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', f'{w}x{h}',
                                   '-r', str(fps), '-i', '-', '-c:v', 'ffv1', path], stdin=subprocess.PIPE)

    def write(self, a):
        self.p.stdin.write(np.ascontiguousarray(a, dtype=np.uint8).tobytes())

    def close(self):
        self.p.stdin.close()
        if self.p.wait() != 0:
            raise RuntimeError('ffmpeg failed to write the video')


# ---------------------------------------------------------------- segmentation

@torch.no_grad()
def segment(clip, out):
    w, h, n = probe(clip)
    model = torch.jit.load(os.path.join(WEIGHTS, 'rvm_mobilenetv3_fp32.torchscript'), map_location=DEV).eval()
    rec = [None] * 4
    # RVM recommends 0.25–0.5 for HD; Ultra uses full resolution: finer edges (hair, fingers)
    ratio = torch.tensor([1.0 if ULTRA else min(1.0, 512 / max(w, h))], device=DEV)
    writer = GrayWriter(out, w, h)
    hist = []
    coverage = []
    t0 = time.time()
    for i, rgb in enumerate(read_frames(clip, w, h)):
        x = torch.from_numpy(rgb).to(DEV).permute(2, 0, 1)[None].float() / 255
        fgr, pha, *rec = model(x, *rec, ratio)
        a = pha[0, 0]
        # docs/05: median over three frames + one-pixel erosion (removes the light background fringe)
        hist = (hist + [a])[-3:]
        m = torch.stack(hist).median(0).values if len(hist) == 3 else a
        m = -F.max_pool2d(-m[None, None], 3, 1, 1)[0, 0]
        writer.write((m.clamp(0, 1) * 255).round().byte().cpu().numpy())
        coverage.append(float((m > 0.5).float().mean()))
        if i % 10 == 0:
            log(f'segment {i}/{n}')
    writer.close()
    # share of the frame covered by the person: the worker uses it to decide whether a person was found at all
    json.dump({'coverage_mean': float(np.mean(coverage)) if coverage else 0.0, 'frames': len(coverage)}, open(out + '.json', 'w'))
    log(f'segment: {n} frames in {time.time() - t0:.1f} s, silhouette share {np.mean(coverage) if coverage else 0:.3f}')


# ---------------------------------------------------------------- depth

SAPIENS_HW = (1024, 768)
MEAN = torch.tensor([123.5, 116.5, 103.5]).view(1, 3, 1, 1)
STD = torch.tensor([58.5, 57.0, 57.5]).view(1, 3, 1, 1)


# Ultra (2026-10-10, experimental, up to 30 minutes): every frame, crop around the person, mirrored averaging,
# softer blur and two-sided temporal smoothing. The other qualities work as before.
ULTRA = os.environ.get('HOLO_DEPTH_ULTRA') == '1'
OOM_EXIT = 4  # GPU busy (out of memory): the worker takes the fallback path instead of failing the message


def person_box(masks, w, h, aspect):
    """One box for the whole clip: wherever the person appears + margins, at the model's aspect ratio (it must not jitter)."""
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
    if bw / bh > aspect:  # too wide: extend the height
        c, bh = (y0 + y1) / 2, bw / aspect
        y0, y1 = c - bh / 2, c + bh / 2
    else:
        c, bw = (x0 + x1) / 2, bh * aspect
        x0, x1 = c - bw / 2, c + bw / 2
    return int(np.floor(x0)), int(np.floor(y0)), int(np.ceil(x1)), int(np.ceil(y1))


def fill_background(d, inside):
    """The background takes the value of the nearest silhouette edge: otherwise vertices past the edge stretch into a "curtain"."""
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
    # weights depend on quality (HOLO_DEPTH_WEIGHTS), 0.3B by default
    weights = os.environ.get('HOLO_DEPTH_WEIGHTS') or 'sapiens_0.3b_render_people_epoch_100_torchscript.pt2'
    log(f'depth: weights {weights}')
    model = torch.jit.load(os.path.join(WEIGHTS, weights), map_location=DEV).eval()
    dtype = torch.float16 if DEV == 'cuda' else torch.float32
    model = model.to(dtype)
    H, W = SAPIENS_HW
    mean, std = MEAN.to(DEV, dtype), STD.to(DEV, dtype)
    log(f'depth: model loaded in {time.time() - t_load:.1f} s')

    # Body depth changes slowly: the model runs on keyframes, with linear interpolation in between.
    # Color and mask stay per-frame. The stride keeps within the docs/05 budget (< 60 s per 15 s of video).
    per_frame_s = float(os.environ.get('HOLO_DEPTH_FRAME_S', '0.52'))
    # budget proportional to length: 2.5 s per second of video (15 s → ~38 s), but at least 8 s
    per_s = float(os.environ.get('HOLO_DEPTH_BUDGET_PER_S', '2.5'))
    budget_s = float(os.environ.get('HOLO_DEPTH_BUDGET_S', '0')) or max(8.0, n / 30 * per_s)
    stride = 1 if ULTRA else max(1, int(np.ceil(n * per_frame_s / budget_s)))
    masks = [m > 127 for m in read_frames(mask_path, w, h, gray=True)]
    # Region the model sees (x0, y0, x1, y1; may extend past the frame, padded with black).
    # Normally the whole 9:16 frame, padded in width to the model's 3:4: the person fills part of its view.
    # Ultra: a box around the person for the whole clip, so face and hands get the model's full resolution.
    pad_w = int(round(h * W / H))
    # head / waist up (HOLO_FRAMING): the mask is already cut, so box it and the face gets the model's full resolution
    FORCED = os.environ.get('HOLO_FRAMING') or None
    box = (person_box(masks, w, h, W / H) if ULTRA or FORCED in ('head', 'torso') else None) or (-((pad_w - w) // 2), 0, w + (pad_w - w) - (pad_w - w) // 2, h)
    bx0, by0, bx1, by1 = box
    log(f'depth: model region {box}' + (' (around the person)' if ULTRA or FORCED in ('head', 'torso') else ''))

    def infer(x):
        y = model((x - mean) / std)
        if ULTRA:  # average with the mirrored frame: less noise and model bias
            y = (y + torch.flip(model((torch.flip(x, dims=[3]) - mean) / std), dims=[3])) / 2
        return y

    keys = {}
    t0 = time.time()
    for i, rgb in enumerate(read_frames(clip, w, h)):
        if i % stride and i != n - 1:
            continue
        x = torch.from_numpy(rgb).to(DEV).permute(2, 0, 1)[None].to(dtype)
        # cut the model region, padding with black past the frame: after padding, point (x, y) is at (x+pl, y+pt)
        pl, pt = max(0, -bx0), max(0, -by0)
        x = F.pad(x, (pl, max(0, bx1 - w), pt, max(0, by1 - h)), value=0)[:, :, by0 + pt:by1 + pt, bx0 + pl:bx1 + pl]
        x = F.interpolate(x, size=(H, W), mode='bilinear', align_corners=False)
        y = infer(x)
        y = F.interpolate(y.float(), size=(by1 - by0, bx1 - bx0), mode='bilinear', align_corners=False)[0, 0]
        # back into the frame: the part of the region inside the frame
        full = torch.zeros((h, w), device=y.device)
        sx0, sy0 = max(0, -bx0), max(0, -by0)
        fx0, fy0, fx1, fy1 = max(0, bx0), max(0, by0), min(w, bx1), min(h, by1)
        full[fy0:fy1, fx0:fx1] = y[sy0:sy0 + (fy1 - fy0), sx0:sx0 + (fx1 - fx0)]
        keys[i] = full.cpu().numpy().astype(np.float16)
        log(f'depth {i}/{n} (stride {stride})')
    log(f'depth: {len(keys)} keyframes of {len(masks)} frames in {time.time() - t0:.1f} s')
    ks = sorted(keys)

    def raw_at(i):
        j = np.searchsorted(ks, i)
        if j < len(ks) and ks[j] == i:
            return keys[i].astype(np.float32)
        a, b = ks[max(0, j - 1)], ks[min(len(ks) - 1, j)]
        t = 0.0 if b == a else (i - a) / (b - a)
        return (1 - t) * keys[a].astype(np.float32) + t * keys[b].astype(np.float32)

    # Normalize over the whole clip within the silhouette (docs/03: range fits the actual scene spread, not an abstract one)
    vals = np.concatenate([keys[k].astype(np.float32)[masks[k]] for k in ks if masks[k].any()] or [np.zeros(1)])
    lo, hi = np.percentile(vals, [2, 98]) if vals.size > 10 else (0.0, 1.0)
    span = max(hi - lo, 1e-6)
    # Sign: Sapiens outputs "larger = farther". Checked per clip: the silhouette center must be closer than the edge.
    near_is_low = True
    t_post = time.time()
    writer = GrayWriter(out, w, h)
    prev = None
    resets = 0
    import cv2
    # Ultra: less noise (every frame, mirrored averaging), so blur less and keep facial features
    blur = 1.2 if ULTRA else 2.5

    def spatial(i):
        m = masks[i]
        d = np.clip((raw_at(i) - lo) / span, 0, 1).astype(np.float32)
        # light smoothing inside the silhouette: clothing folds must not read as a crumpled surface
        mf = m.astype(np.float32)
        d = cv2.GaussianBlur(d * mf, (0, 0), blur) / np.maximum(cv2.GaussianBlur(mf, (0, 0), blur), 1e-3)
        return d if near_is_low else 1 - d

    cache = {}

    def frame(i):  # 5-frame window: only it is kept in memory
        if i not in cache:
            cache[i] = spatial(i)
            for k in [k for k in cache if k < i - 2]:
                del cache[k]
        return cache[i]

    for i, m in enumerate(masks):
        if ULTRA:
            # Processing is offline, so smooth over time in both directions (±2 frames), not only backwards:
            # no trail. A neighbor's weight drops where depth differs sharply (motion), so edges don't smear.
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
            # docs/05: exponential smoothing ~0.6 with protection against sudden motion
            if prev is not None:
                diff = float(np.abs(d - prev)[m].mean()) if m.any() else 0
                if diff > 0.12:
                    resets += 1
                else:
                    d = 0.6 * prev + 0.4 * d
            prev = d
        writer.write(np.round(fill_background(d, m) * 255))
    writer.close()
    log(f'depth: normalized and written in {time.time() - t_post:.1f} s')

    # Framing: head / waist up / full body, from the silhouette box (a rough heuristic, see the journal)
    occ = np.mean([m.any(axis=1).mean() for m in masks]) if masks else 0
    widths = [m.any(axis=0).mean() for m in masks]
    touches_bottom = np.mean([m[-max(1, h // 40):].any() for m in masks]) > 0.5
    framing = FORCED or ('full' if (not touches_bottom and occ > 0.5) else ('head' if np.mean(widths) > 0.55 else 'torso'))
    info = {'framing': framing, 'raw_range': [float(lo), float(hi)], 'temporal_resets': resets, 'frames': len(masks), 'depth_keyframes': len(ks), 'stride': stride,
            'ultra': ULTRA, 'box': [int(v) for v in box]}
    json.dump(info, open(info_path, 'w'))
    log(f'depth info: {info}')


# ---------------------------------------------------------------- what to cut out: head, waist up, object

def head_geometry(m):
    """Head from the silhouette shape (works from behind too, where there is no face): crown → neck → shoulders.
    Row width is the silhouette run containing the head axis (raised arms beside it are not counted).
    → (cx, top, neck, hw), or None when there is no silhouette. neck = None: no shoulders in frame (head close-up)."""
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
        # below the neck: noticeably wider than the head (shoulders, arms); the neck is the narrowest point in between
        if hw > 8 and i > 0.6 * hw and v > 1.2 * hw:
            lo, hi = int(0.6 * hw), min(len(wd), i + int(0.3 * hw))
            return cx, top, top + lo + int(np.argmin(wd[lo:hi])), hw
        if i <= 1.4 * max(hw, 8):  # while still within the head, remember its width
            hw = max(hw, float(v))
    return cx, top, None, hw


def smooth_track(vals, win=9):
    """Median over time: the head does not jitter frame to frame; gaps (None) are filled from neighbors"""
    arr = np.array([np.nan if v is None else v for v in vals], np.float32)
    ok = ~np.isnan(arr)
    if not ok.any():
        return None
    arr = np.interp(np.arange(len(arr)), np.flatnonzero(ok), arr[ok])
    return np.array([np.median(arr[max(0, i - win // 2):i + win // 2 + 1]) for i in range(len(arr))])


# YuNet face detector (OpenCV, MIT; 230 KB): huggingface.co/opencv/face_detection_yunet → weights/.
# Without the file the head is found only from the silhouette shape (worse: hands near the head confuse it).
YUNET = 'face_detection_yunet_2023mar.onnx'


def track_faces(clip, w, h, masks, step=2):
    """Face every `step` frames: the largest one whose center is on the silhouette. → {frame: (cx, cy, fw, fh)}, or None without weights"""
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
    """Head (with hair and neck, no shoulders) or waist up. Anchored on the face (YuNet), interpolated between detections;
    if there is no face in the whole clip (back of the head, no weights), use the silhouette: the narrowest point between head and shoulders."""
    w, h, n = probe(clip)
    masks = [m for m in read_frames(mask_path, w, h, gray=True)]
    binary = [m > 127 for m in masks]
    faces = track_faces(clip, w, h, binary) or {}
    by_face = len(faces) > 0
    if by_face:
        ks = sorted(faces)
        raw = np.array([faces[k] for k in ks], np.float32)
        # center: median over 5 detections (drops spurious "faces"); size: over 31, since a face does not grow in jumps
        # and a size jump (hands at the face) would otherwise pull the waist line down to the knees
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
            bottom = chin + (0.25 * fh if subject == 'head' else 2.9 * fh)  # waist ≈ three heads below the crown
            cx_i, half = fx, 0.95 * fw
        elif neck is not None and cx is not None and hw is not None:
            head_h = max(8.0, neck[i] - top[i])
            bottom = neck[i] + (0.15 * head_h if subject == 'head' else 2.7 * head_h)
            cx_i, half = cx[i], 0.65 * hw[i]
        else:  # neither face nor neck (close-up): nothing to cut
            bottom = None
        if bottom is None:
            keep = 1.0
        else:
            keep = np.clip((bottom - yy) / feather + 0.5, 0, 1)
            if subject == 'head':  # no shoulders: width is the head plus a margin for hair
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
    """Not a person: an object in the middle of the frame. GrabCut with a centered box on the first frame, then from the previous mask.
    No weights or GPU; works for an object that contrasts with the background. The person model (RVM) cannot cut out objects."""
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
            b = max(2, sw // 50)  # the frame border is background
            gc[:b], gc[-b:], gc[:, :b], gc[:, -b:] = cv2.GC_BGD, cv2.GC_BGD, cv2.GC_BGD, cv2.GC_BGD
            cv2.grabCut(img, gc, None, bgd, fgd, 1, cv2.GC_INIT_WITH_MASK)
        fg = ((gc == cv2.GC_FGD) | (gc == cv2.GC_PR_FGD)).astype(np.uint8)
        # the largest piece is the object; small background bits are dropped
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
    log(f'object: share {np.mean(coverage) if coverage else 0:.3f}')


NO_GPU_EXIT = 3


if __name__ == '__main__':
    cmd, *args = sys.argv[1:]
    if cmd == 'gpu':
        print('yes' if torch.cuda.is_available() else 'no')
        sys.exit(0)
    if cmd in ('region', 'object'):  # OpenCV on the CPU: no GPU needed
        {'region': region, 'object': segment_object}[cmd](*args)
        sys.exit(0)
    # Without CUDA the models run on the CPU tens of times slower and miss the worker timeout.
    # This happens after an NVIDIA driver auto-update without a reboot. Refuse immediately and loudly.
    if DEV != 'cuda' and not os.environ.get('HOLO_ALLOW_CPU'):
        log('no GPU: CUDA unavailable (NVIDIA driver updated without a reboot?)')
        sys.exit(NO_GPU_EXIT)
    try:
        {'segment': segment, 'depth': depth}[cmd](*args)
    except RuntimeError as e:  # torch.OutOfMemoryError is a RuntimeError too
        # Another program holds the GPU (2026-10-10: 1.3 GB free of 8): do not fail silently,
        # tell the worker so it takes the fallback path and the message is still built
        if 'out of memory' not in str(e).lower():
            raise
        free = torch.cuda.mem_get_info()[0] / 2**30 if torch.cuda.is_available() else 0
        log(f'GPU busy: out of memory ({free:.1f} GB free) — {str(e).splitlines()[0][:160]}')
        sys.exit(OOM_EXIT)
