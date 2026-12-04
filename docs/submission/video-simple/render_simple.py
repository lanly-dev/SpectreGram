#!/usr/bin/env python3
"""Simple flat storybook story act for the SpectreGram sharp cut.
Every visual beat is keyed to a narration word time from words_sharp.json:
badge 19.16 · costume 29.56 · Spek 33.06 · cutoff 37.97 · hand 41.47
streaming 44.59 · resurrect 58.02 · Kiro 59.21. 1920x1080 @ 30 fps, 0-64.9 s.
"""
import math, os
import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H, FPS = 1920, 1080, 30
DUR = 64.906
OUT = os.path.expanduser('~/workspace/spectregram-simple/frames')
os.makedirs(OUT, exist_ok=True)
FB = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
FR = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'

def font(sz, bold=True):
    return ImageFont.truetype(FB if bold else FR, sz)

def clamp(x, a=0.0, b=1.0):
    return max(a, min(b, x))

def ease(x):
    x = clamp(x)
    return x * x * (3 - 2 * x)

def ease_out(x):
    x = clamp(x)
    return 1 - (1 - x) ** 3

def ease_out_back(x):
    x = clamp(x)
    c = 1.70158
    return 1 + (c + 1) * (x - 1) ** 3 + c * (x - 1) ** 2

def star(d, cx, cy, r, col):
    d.polygon([(cx, cy - r), (cx + r * 0.28, cy - r * 0.28), (cx + r, cy),
               (cx + r * 0.28, cy + r * 0.28), (cx, cy + r),
               (cx - r * 0.28, cy + r * 0.28), (cx - r, cy),
               (cx - r * 0.28, cy - r * 0.28)], fill=col)

def sparkle_burst(d, cx, cy, t0, t, col=(255, 214, 90)):
    lt = t - t0
    if lt < 0 or lt > 1.1:
        return
    for (dx, dy, ph) in ((0, -70, 0.0), (-64, -30, 0.12), (58, -38, 0.2),
                         (-30, 26, 0.3), (44, 30, 0.08)):
        p = clamp((lt - ph) / 0.7)
        if p <= 0:
            continue
        r = 20 * math.sin(p * math.pi) + 2
        star(d, cx + dx * (0.4 + 0.6 * p), cy + dy * (0.4 + 0.6 * p), r, col)

def ghost_layer(img, cx, cy, s, mood, bob, alpha):
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    ghost(ImageDraw.Draw(layer), cx, cy, s, mood, bob)
    a = layer.getchannel('A').point(lambda v: int(v * alpha))
    layer.putalpha(a)
    return Image.alpha_composite(img.convert('RGBA'), layer).convert('RGB')

# palette
BG     = (14, 22, 40)
BG_DIM = (10, 15, 28)
WOOD   = (107, 74, 47)
WOOD_D = (84, 57, 36)
PAPER  = (238, 230, 214)
GOLD   = (242, 177, 52)
ORANGE = (255, 140, 66)
INK    = (24, 30, 46)
GREY   = (120, 130, 148)
DISCS  = [(198, 84, 84), (84, 140, 198), (96, 178, 120), (232, 190, 90),
          (160, 110, 200), (90, 180, 190), (220, 130, 160), (140, 160, 90)]

def ghost(d, cx, cy, s=1.0, mood='happy', bob=0.0):
    """Simple round ghost: white blob, two eyes, mouth by mood."""
    cy += bob
    w, h = 150 * s, 190 * s
    d.ellipse([cx - w/2, cy - h/2, cx + w/2, cy + h/6], fill=(245, 246, 250))
    # wavy bottom
    for i in range(5):
        x0 = cx - w/2 + i * (w/5)
        d.ellipse([x0, cy + h/6 - 14*s, x0 + w/5, cy + h/6 + 16*s],
                  fill=(245, 246, 250))
    d.rectangle([cx - w/2, cy + h/6 - 2, cx + w/2, cy + h/6 + 2],
                fill=(245, 246, 250))
    ey = cy - h/6
    for sgn in (-1, 1):
        ex = cx + sgn * 34 * s
        d.ellipse([ex - 11*s, ey - 15*s, ex + 11*s, ey + 15*s], fill=INK)
        if mood == 'worried':
            d.line([ex - 16*s, ey - 34*s, ex + 16*s, ey - 24*s],
                   fill=INK, width=max(2, int(5*s)))
    if mood == 'happy':
        d.arc([cx - 22*s, ey + 12*s, cx + 22*s, ey + 48*s], 15, 165,
              fill=INK, width=max(2, int(5*s)))
    elif mood == 'worried':
        d.arc([cx - 18*s, ey + 26*s, cx + 18*s, ey + 58*s], 195, 345,
              fill=INK, width=max(2, int(5*s)))
    else:  # flat / tired
        d.line([cx - 16*s, ey + 30*s, cx + 16*s, ey + 30*s],
               fill=INK, width=max(2, int(5*s)))

def disc(d, cx, cy, r, col):
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=col)
    d.ellipse([cx - r*0.22, cy - r*0.22, cx + r*0.22, cy + r*0.22], fill=BG)

def shelf_unit(d, x, y, w, items, dim=1.0):
    """One shelf board with a row of discs/files standing on it."""
    for (kind, col, wd) in items:
        if kind == 'disc':
            disc(d, x + wd/2, y - wd/2, wd/2,
                 tuple(int(c * dim) for c in col))
        else:
            d.rounded_rectangle([x, y - 120, x + wd, y],
                                6, fill=tuple(int(c * dim) for c in col))
        x += wd + 14
    d.rectangle([0, y, W, y + 18], fill=WOOD if dim == 1.0 else WOOD_D)

def shelves_bg(d, dim=1.0, seed=3):
    rng = np.random.default_rng(seed)
    for row, y in enumerate((330, 620, 910)):
        items, x = [], 90
        while x < W - 260:
            if rng.random() < 0.55:
                items.append(('disc', DISCS[int(rng.integers(0, len(DISCS)))],
                              int(rng.integers(95, 130))))
            else:
                items.append(('file', DISCS[int(rng.integers(0, len(DISCS)))],
                              int(rng.integers(38, 55))))
            x += items[-1][2] + 14
        shelf_unit(d, 90, y, W - 180, items, dim)

def label(d, cx, cy, text, sz, col, bold=True):
    f = font(sz, bold)
    box = d.textbbox((0, 0), text, font=f)
    d.text((cx - (box[2]-box[0])/2, cy - (box[3]-box[1])/2), text,
           font=f, fill=col)

def file_icon(img, d, x, y, w, text, body, ink, fold, band_text):
    """Audio-file icon: portrait document with the top corners removed
    (deep rounding, no fold), beamed double note, label band."""
    h = int(w * 1.18)
    r = int(w * 0.045)
    top_r = int(w * 0.30)
    m = Image.new('L', (int(w), int(h)), 0)
    md = ImageDraw.Draw(m)
    md.rounded_rectangle([0, 0, w, h], top_r, fill=255)
    md.rectangle([0, top_r, w, h - r], fill=255)
    md.rounded_rectangle([0, h - 2 * r, w, h], r, fill=255)
    layer = Image.new('RGBA', (int(w), int(h)), body + (255,))
    layer.putalpha(m)
    img.paste(layer, (int(x), int(y)), layer)
    # beamed double eighth note
    h1 = (x + 0.35 * w, y + 0.60 * h)
    h2 = (x + 0.68 * w, y + 0.545 * h)
    sw = max(6, int(0.028 * w))
    top1, top2 = y + 0.285 * h, y + 0.24 * h
    for (hx, hy), top in ((h1, top1), (h2, top2)):
        d.rectangle([hx + 0.062 * w, top, hx + 0.062 * w + sw, hy], fill=ink)
    d.polygon([(h1[0] + 0.062 * w, top1), (h2[0] + 0.062 * w + sw, top2),
               (h2[0] + 0.062 * w + sw, top2 + 0.05 * h),
               (h1[0] + 0.062 * w, top1 + 0.05 * h)], fill=ink)
    for (hx, hy) in (h1, h2):
        d.ellipse([hx - 0.088 * w, hy - 0.058 * w, hx + 0.088 * w,
                   hy + 0.058 * w], fill=ink)
    # label band across the bottom
    bh = int(h * 0.185)
    d.rounded_rectangle([x, y + h - bh, x + w, y + h], r, fill=ink)
    d.rectangle([x, y + h - bh, x + w, y + h - r], fill=ink)
    label(d, x + w / 2, y + h - bh / 2, text, int(bh * 0.6), band_text)

def ghost_sheet(img, cx, top, w, tilt=0.0, h=None):
    """A white ghost cloth draped over the file: shallow dome top,
    straight sides, flat bottom edge, two black eye holes.
    tilt (0..1) rotates it as the costume slips."""
    if h is None:
        h = int(w * 0.80)
    pad = 34
    size = (w + 2 * pad, h + 2 * pad)
    mask = Image.new('L', size, 0)
    md = ImageDraw.Draw(mask)
    x0, y0, x1, y1 = pad, pad, pad + w, pad + h
    cap = int(w * 0.30)
    md.pieslice([x0, y0, x1, y0 + 2 * cap], 180, 360, fill=255)
    md.rectangle([x0, y0 + cap, x1, y1], fill=255)
    sw = w / 5
    sheet = Image.new('RGBA', size, (240, 242, 248, 255))
    sheet.putalpha(mask)
    sd = ImageDraw.Draw(sheet)
    for fx_ in (0.30, 0.70):
        lx = x0 + w * fx_
        sd.line([lx, y0 + int(w * 0.30) + 24, lx, y1 - 12],
                fill=(213, 219, 231, 255), width=5)
    for sgn in (-1, 1):
        ex = pad + w / 2 + sgn * w * 0.145
        ey = y0 + h * 0.36
        sd.ellipse([ex - w * 0.038, ey - w * 0.052, ex + w * 0.038,
                    ey + w * 0.052], fill=(16, 20, 32, 255))
    if tilt:
        sheet = sheet.rotate(tilt * 9, resample=Image.BICUBIC,
                             center=(pad + w / 2, pad + h / 2))
    shadow = Image.new('RGBA', size, (0, 0, 0, 255))
    shadow.putalpha(mask.point(lambda a: int(a * 0.35)))
    if tilt:
        shadow = shadow.rotate(tilt * 9, resample=Image.BICUBIC,
                               center=(pad + w / 2, pad + h / 2))
    px, py = int(cx - w / 2 - pad), int(top - pad)
    img.paste(shadow, (px + 5, py + 9), shadow)
    img.paste(sheet, (px, py), sheet)
    return img

def dome_mask(img, cx, cy, w, tilt=0.0):
    """The original black mask with white eye dots, reshaped: a domed
    top (ghost-head silhouette) instead of a flat ellipse."""
    h = int(w * 0.72)
    pad = 26
    size = (w + 2 * pad, h + 2 * pad)
    layer = Image.new('RGBA', size, (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    x0, y0, x1, y1 = pad, pad, pad + w, pad + h
    ld.pieslice([x0, y0, x1, y0 + w], 180, 360, fill=(16, 20, 32, 255))
    ld.rectangle([x0, y0 + w / 2, x1, y1], fill=(16, 20, 32, 255))
    ld.ellipse([x0, y1 - w * 0.18, x1, y1 + w * 0.18],
               fill=(16, 20, 32, 255))
    for sgn in (-1, 1):
        ex = pad + w / 2 + sgn * w * 0.24
        ey = y0 + h * 0.52
        r = w * 0.088
        ld.ellipse([ex - r, ey - r, ex + r, ey + r],
                   fill=(232, 236, 244, 255))
    if tilt:
        layer = layer.rotate(tilt * 9, resample=Image.BICUBIC,
                             center=(pad + w / 2, pad + h / 2))
    img.paste(layer, (int(cx - w / 2 - pad), int(cy - h / 2 - pad)), layer)
    return img

def scene_hook(t):
    """Opening gag (replaces the old text hook): a FLAC in a costume."""
    img = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(img)
    shelves_bg(d, dim=0.6)
    # audio-file icons, centre; the FLAC drops in with an overshoot
    fx, fy, fs = 730, 260, 460
    sway = math.sin(t * 1.6) * 6
    drop = (1 - ease_out_back(t / 0.65)) * -150
    # dull MP3 icon underneath, revealed as the cover slips near the end
    file_icon(img, d, fx, fy, fs, 'MP3', (156, 162, 176), (84, 90, 104),
              (128, 134, 148), (216, 220, 230))
    slip = ease((t - 3.5) / 1.2) * 92
    ox, oy = sway - slip * 0.35, -slip + drop
    file_icon(img, d, fx + ox, fy + oy, fs, 'FLAC', (246, 231, 199), (112, 88, 60),
              (216, 184, 120), (246, 231, 199))
    tilt = slip / 92.0  # 0..1 as the cover slips: the costume slips too
    img = ghost_sheet(img, fx + fs/2 + ox, fy - 10 + oy, int(fs * 1.02),
                      tilt, h=int(fs * 0.96))
    d = ImageDraw.Draw(img)
    # sparkles of pride while the costume still looks convincing
    sparkle_burst(d, fx + 30, fy + 10, 1.15, t)
    sparkle_burst(d, fx + fs - 10, fy + 150, 1.95, t)
    # ghost: admiring bob, then a startled jump when the cover slips
    jump = 0.0
    if t > 3.62:
        jump = -48 * math.sin(clamp((t - 3.62) / 0.45) * math.pi)
    ghost(d, 400, 700 + jump, 1.2, 'happy', bob=math.sin(t * 2.0) * 9)
    if t > 3.7:
        pop = ease_out_back((t - 3.7) / 0.25)
        label(d, 400, 452 + jump, '!', int(40 + 44 * pop), ORANGE)
    return img

def scene_shelves(t):
    img = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(img)
    shelves_bg(d)
    # items pop in staggered over the first seconds
    n = int(clamp((t - 0.4) / 5.0) * 40)
    rng = np.random.default_rng(3)
    shown = 0
    for row, y in enumerate((330, 620, 910)):
        x = 90
        while x < W - 260 and shown < 60:
            shown += 1
            if shown > n:
                pass
            x += 120
    gx = 260 + clamp((t - 5.0) / 5.0) * 1380
    bob = math.sin(t * 2.2) * 10
    # motion trail: two faint ghosts behind the real one
    img = ghost_layer(img, gx - 108, 800, 1.15, 'happy', bob, 0.14)
    img = ghost_layer(img, gx - 54, 800, 1.15, 'happy', bob, 0.26)
    d = ImageDraw.Draw(img)
    ghost(d, gx, 800, 1.15, 'happy', bob=bob)
    # glints off the records as the ghost drifts past
    sparkle_burst(d, 330, 210, 6.2, t, col=(255, 240, 190))
    sparkle_burst(d, 900, 500, 7.6, t, col=(255, 240, 190))
    sparkle_burst(d, 1480, 210, 9.0, t, col=(255, 240, 190))
    # dark foreground plank sweeping faster: parallax
    par = clamp((t - 5.0) / 5.0)
    d.rectangle([-140 * par - 60, 1020, W + 200 - 140 * par, 1080],
                fill=(8, 12, 22))
    return img

def scene_badge(t):
    img = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(img)
    shelves_bg(d, dim=0.55)
    # big folder centre
    fx, fy, fw, fh = 660, 300, 600, 520
    d.rounded_rectangle([fx, fy + 36, fx + fw, fy + fh], 18,
                        fill=(214, 164, 84))
    d.rounded_rectangle([fx, fy, fx + 240, fy + 56], 14, fill=(214, 164, 84))
    d.rounded_rectangle([fx + 26, fy + 120, fx + fw - 26, fy + fh - 30], 12,
                        fill=(226, 182, 104))
    ghost(d, 420, 700, 1.2, 'happy', bob=math.sin(t * 2.0) * 9)
    # medal pins on at 'badge' 19.16 (scene-local 8.86): falls with an
    # overshoot bounce, ring pulse + sparkles when it lands
    lt = t - 10.3
    thud = 0.0
    if lt > 8.3:
        p = ease_out_back((lt - 8.3) / 0.55)
        my = 300 + (1 - p) * -340
        mx, mr = 960, 92
        d.line([mx, my - mr - 60, mx, my - mr], fill=GOLD, width=16)
        d.ellipse([mx - mr, my - mr, mx + mr, my + mr], fill=GOLD,
                  outline=(255, 220, 130), width=6)
        d.polygon([(mx, my - 44), (mx + 13, my - 13), (mx + 46, my - 10),
                   (mx + 21, my + 12), (mx + 28, my + 44), (mx, my + 26),
                   (mx - 28, my + 44), (mx - 21, my + 12), (mx - 46, my - 10),
                   (mx - 13, my - 13)], fill=(255, 226, 150))
        if lt > 8.85:
            rp = clamp((lt - 8.85) / 0.8)
            rr = mr + 14 + rp * 90
            d.ellipse([mx - rr, 300 - rr, mx + rr, 300 + rr],
                      outline=(255, 220, 130), width=max(1, int(6 * (1 - rp))))
            sparkle_burst(d, mx - 110, 240, 19.2, t)
            sparkle_burst(d, mx + 120, 350, 19.45, t)
    return img

def scene_doubt(t):
    img = Image.new('RGB', (W, H), BG_DIM)
    d = ImageDraw.Draw(img)
    shelves_bg(d, dim=0.4)
    lt = t - 20.6
    # the icons under suspicion slide in from the right, centre
    fx, fy, fs = 730, 260, 460
    fx += int((1 - ease_out(lt / 0.7)) * 560)
    # dull MP3 icon underneath
    file_icon(img, d, fx, fy, fs, 'MP3', (156, 162, 176), (84, 90, 104),
              (128, 134, 148), (216, 220, 230))
    # shiny FLAC icon that slides off at 'costume' 29.56 (local 8.96)
    slide = ease((lt - 8.9) / 1.1)
    ox, oy = slide * 620, -slide * 260
    file_icon(img, d, fx + ox, fy + oy, fs, 'FLAC', (246, 231, 199), (112, 88, 60),
              (216, 184, 120), (246, 231, 199))
    # ghost cloth draped on the cover icon
    img = ghost_sheet(img, fx + fs/2 + ox, fy - 10 + oy, int(fs * 1.02),
                      slide * 0.6, h=int(fs * 0.96))
    d = ImageDraw.Draw(img)
    # question mark pulses over the suspect file; worried ghost, and a
    # sweat drop once the costume comes off
    if lt < 8.9:
        label(d, 960, 190, '?', int(150 + 15 * math.sin(t * 3.2)), ORANGE)
    ghost(d, 380, 720, 1.2, 'worried', bob=math.sin(t * 1.7) * 8)
    if 9.7 < lt < 10.9:
        sy = 640 + (lt - 9.7) * 110
        d.ellipse([468, sy, 486, sy + 26], fill=(120, 190, 240))
        d.polygon([(477, sy - 12), (486, sy + 8), (468, sy + 8)],
                  fill=(120, 190, 240))
    return img

def bars_heights(n=46, seed=7):
    rng = np.random.default_rng(seed)
    base = rng.random(n) * 0.55 + 0.25
    base[6:12] += 0.3
    return np.clip(base, 0, 1)

def scene_check(t):
    img = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(img)
    lt = t - 33.5
    # window
    wx, wy, ww, wh = 430, 210, 1060, 620
    d.rounded_rectangle([wx, wy, wx + ww, wy + wh], 16, fill=(20, 30, 52),
                        outline=(90, 110, 150), width=4)
    d.rounded_rectangle([wx, wy, wx + ww, wy + 64], 16, fill=(38, 54, 86))
    for i, c in enumerate(((198, 84, 84), (232, 190, 90), (96, 178, 120))):
        d.ellipse([wx + 26 + i*42, wy + 20, wx + 50 + i*42, wy + 44], fill=c)
    label(d, wx + 300, wy + 32, 'Spek', 32, (170, 185, 215))
    # spectrogram bars fill up to the shelf; cutoff line at 'cutoff' 37.97
    hs = bars_heights()
    shelf_y = wy + 64 + (wh - 64) * 0.42
    base_y = wy + wh - 26
    fill_p = ease((lt - 1.2) / 3.0)
    for i, h in enumerate(hs):
        bx = wx + 46 + i * 21
        top = base_y - (base_y - (wy + 90)) * h
        if top < shelf_y:
            top = shelf_y
        if i / len(hs) <= fill_p:
            d.rectangle([bx, top, bx + 15, base_y], fill=ORANGE)
    # a scan line sweeps the window while it works
    scan_y = wy + 84 + (lt * 300) % (wh - 120)
    d.line([wx + 24, scan_y, wx + ww - 24, scan_y], fill=(70, 100, 150), width=3)
    d.line([wx + 24, scan_y - 5, wx + ww - 24, scan_y - 5],
           fill=(46, 66, 104), width=2)
    if lt > 4.4:
        p = ease((lt - 4.4) / 0.5)
        xe = wx + 46 + p * (ww - 92)
        pulse_w = 6 + int(2.5 * math.sin(t * 5.0)) if p >= 1.0 else 6
        d.line([wx + 40, shelf_y, xe, shelf_y], fill=(255, 90, 90),
               width=pulse_w)
        if p >= 1.0:
            label(d, wx + ww - 120, shelf_y - 42, '15 kHz', 40, (255, 120, 120))
    # queue of files at the left, checked one by one from 'hand' 41.47
    for i in range(3):
        qy = 330 + i * 170
        d.rounded_rectangle([110, qy, 320, qy + 130], 10, fill=(70, 84, 112))
        label(d, 215, qy + 65, '.flac', 40, (200, 208, 224))
        done_at = 7.9 + i * 0.55
        if lt > done_at:
            d.line([150, qy + 68, 195, qy + 100], fill=(110, 230, 140), width=12)
            d.line([195, qy + 100, 285, qy + 34], fill=(110, 230, 140), width=12)
            rp = clamp((lt - done_at) / 0.5)
            if rp < 1.0:
                rr = 20 + rp * 42
                d.ellipse([215 - rr, qy + 65 - rr, 215 + rr, qy + 65 + rr],
                          outline=(110, 230, 140),
                          width=max(1, int(5 * (1 - rp))))
    ghost(d, 1700, 760, 1.05, 'tired', bob=math.sin(t * 1.4) * 6)
    return img

def music_note(d, x, y, s, col):
    """One eighth note: oval head, stem, flag."""
    d.ellipse([x - 30*s, y - 20*s, x + 30*s, y + 20*s], fill=col)
    d.rectangle([x + 22*s, y - 130*s, x + 34*s, y - 6*s], fill=col)
    d.polygon([(x + 22*s, y - 130*s), (x + 74*s, y - 104*s),
               (x + 74*s, y - 58*s), (x + 34*s, y - 84*s)], fill=col)

def scene_stream(t):
    img = Image.new('RGB', (W, H), BG_DIM)
    d = ImageDraw.Draw(img)
    shelves_bg(d, dim=0.32)
    # the streaming cloud in the flat icon style: a soft white cloud with
    # a grey-blue shade layer behind it, breathing gently, and one big
    # purple beamed note in front
    br = 1 + 0.02 * math.sin(t * 0.9)
    CCX, CCY = 1010, 470
    def cloud_path(ox, oy, fill):
        for (cx, cy, r) in ((740, 510, 145), (920, 425, 190),
                            (1140, 445, 168), (1300, 510, 135)):
            cx = CCX + (cx - CCX) * br + ox
            cy = CCY + (cy - CCY) * br + oy
            r = r * br
            d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=fill)
        d.rounded_rectangle([CCX + (595 - CCX) * br + ox,
                             CCY + (470 - CCY) * br + oy,
                             CCX + (1425 - CCX) * br + ox,
                             CCY + (645 - CCY) * br + oy], 70, fill=fill)
    cloud_path(16, 12, (196, 208, 226))
    cloud_path(0, 0, (238, 243, 251))
    # the big purple beamed note, bobbing in front of the cloud
    PURPLE = (172, 92, 246)
    nx, ny, nw, nh = 855, 400 + math.sin(t * 1.3) * 8, 330, 410
    h1 = (nx + 0.30 * nw, ny + 0.82 * nh)
    h2 = (nx + 0.74 * nw, ny + 0.74 * nh)
    sw = max(8, int(0.075 * nw))
    top1, top2 = ny + 0.16 * nh, ny + 0.08 * nh
    for (hx, hy), top in ((h1, top1), (h2, top2)):
        d.rectangle([hx + 0.16 * nw, top, hx + 0.16 * nw + sw, hy],
                    fill=PURPLE)
    d.polygon([(h1[0] + 0.16 * nw, top1), (h2[0] + 0.16 * nw + sw, top2),
               (h2[0] + 0.16 * nw + sw, top2 + 0.13 * nh),
               (h1[0] + 0.16 * nw, top1 + 0.13 * nh)], fill=PURPLE)
    for (hx, hy) in (h1, h2):
        d.ellipse([hx - 0.21 * nw, hy - 0.085 * nh, hx + 0.21 * nw,
                   hy + 0.085 * nh], fill=PURPLE)
    # small notes drifting up out of the cloud
    ry = 330 - (t * 9) % 90
    music_note(d, 1470, ry, 0.55, (186, 132, 250))
    ry2 = 350 - ((t * 7 + 40) % 110)
    music_note(d, 545, ry2, 0.45, (186, 132, 250))
    # forgotten box, lower left; its '?' glows faintly now and then
    d.rectangle([120, 830, 430, 990], fill=(88, 72, 52))
    d.rectangle([100, 800, 450, 845], fill=(104, 86, 62))
    glow_p = 0.5 + 0.5 * math.sin(t * 1.8)
    qcol = tuple(int(a + (b - a) * glow_p) for a, b in
                 zip((220, 205, 175), (255, 176, 84)))
    label(d, 275, 905, '?', 84, qcol)
    ghost(d, 1690, 800, 0.95, 'flat', bob=math.sin(t * 1.1) * 7)
    # drifting dust
    rng = np.random.default_rng(11)
    for i in range(26):
        px = (rng.random() * W + t * 14 * (i % 3 + 1)) % W
        py = (rng.random() * H + t * 9) % H
        d.ellipse([px, py, px + 5, py + 5], fill=(150, 165, 195))
    return img

def scene_question(t):
    img = Image.new('RGB', (W, H), BG_DIM)
    d = ImageDraw.Draw(img)
    shelves_bg(d, dim=0.4)
    lt = t - 55.9
    # warm wash grows after 'resurrect' 58.02 (local 2.12)
    warm = ease((lt - 1.9) / 1.2)
    if warm > 0:
        glow = Image.new('RGB', (W, H), (0, 0, 0))
        gd = ImageDraw.Draw(glow)
        gd.ellipse([560, 60, 1240, 740], fill=(int(52 * warm), int(36 * warm), 8))
        img = Image.fromarray(np.clip(np.asarray(img, dtype=int) +
                                      np.asarray(glow, dtype=int), 0, 255).astype('uint8'))
        d = ImageDraw.Draw(img)
    # lightbulb
    bx, by = 900, 210
    if warm > 0:
        for a in range(12):
            ang = a * math.pi / 6
            r0, r1 = 105, 140 + 12 * math.sin(t * 3 + a)
            d.line([bx + math.cos(ang)*r0, by + math.sin(ang)*r0,
                    bx + math.cos(ang)*r1, by + math.sin(ang)*r1],
                   fill=(255, 205, 92), width=8)
    d.ellipse([bx - 62, by - 62, bx + 62, by + 62],
              fill=(255, 214, 105) if warm > 0.4 else (120, 128, 145))
    d.rectangle([bx - 20, by - 92, bx + 20, by - 64], fill=(150, 156, 168))
    # sparkles at the bulb the moment the idea lands
    sparkle_burst(d, 900, 210, 58.15, t)
    # ghost celebrates once the spec page lands
    if warm > 0.4 and lt > 3.3:
        bob = -18 * abs(math.sin((t - 59.2) * 3.0)) * clamp((lt - 3.3) / 0.6) \
            + math.sin(t * 2.4) * 4
    else:
        bob = math.sin(t * 2.4) * (12 if warm > 0.4 else 5)
    ghost(d, 900, 700, 1.3, 'happy' if warm > 0.4 else 'flat', bob=bob)
    # spec page flips in at 'Kiro' 59.21 (local 3.31): drawn on a layer and
    # scaled in from its spine with an overshoot
    p = ease_out_back((lt - 3.3) / 0.6)
    if p > 0:
        page = Image.new('RGBA', (300, 400), (0, 0, 0, 0))
        pd = ImageDraw.Draw(page)
        pd.rounded_rectangle([0, 0, 300, 400], 10, fill=PAPER + (255,))
        label(pd, 150, 52, 'SPEK', 44, INK)
        for i in range(4):
            ly = 120 + i * 52
            pd.line([34, ly, 240 - (i % 2) * 60, ly],
                    fill=(140, 148, 165, 255), width=10)
        pd.line([96, 330, 138, 366], fill=(46, 160, 84, 255), width=13)
        pd.line([138, 366, 216, 292], fill=(46, 160, 84, 255), width=13)
        pw = max(2, int(300 * clamp(p, 0.02, 1.0)))
        page = page.resize((pw, 400))
        img.paste(page, (1560, 330), page)
        d = ImageDraw.Draw(img)
        sparkle_burst(d, 1560, 330, 59.85, t)
    return img

SCENES = [(0.0, scene_hook), (5.0, scene_shelves), (10.3, scene_badge),
          (20.6, scene_doubt),
          (33.5, scene_check), (43.9, scene_stream), (55.9, scene_question)]
XF = 0.5

def render_frame(t):
    idx = 0
    for i, (start, _) in enumerate(SCENES):
        if t >= start:
            idx = i
    start, fn = SCENES[idx]
    img = fn(t)
    if idx + 1 < len(SCENES):
        nstart, nfn = SCENES[idx + 1]
        if t > nstart - XF:
            a = (t - (nstart - XF)) / XF
            img = Image.blend(img, nfn(t), ease(a))
    return img

def main():
    total = int(DUR * FPS)
    for i in range(total):
        t = i / FPS
        render_frame(t).save(f'{OUT}/f{i:05d}.png')
        if i % 300 == 0:
            print(f'frame {i}/{total}', flush=True)
    print('done', total)

if __name__ == '__main__':
    main()
