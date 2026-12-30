#!/usr/bin/env python3
"""Pacer final brand kit — D1 Polished Comet Trail. Geometry identical to concept-d1."""
import os
from PIL import Image, ImageDraw, ImageFont

BRAND = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(BRAND, "final")
os.makedirs(OUT, exist_ok=True)

BG = (11, 15, 12, 255)        # #0B0F0C
GREEN = (34, 211, 154)        # #22D39A
WHITE = (245, 248, 246)
BLACK = (11, 15, 12)

# D1 geometry in 100x100 box: (cx, cy, r, alpha)
DOTS = [(74, 30, 15, 1.0), (49, 46, 10, 0.72), (32, 60, 7, 0.50), (20, 72, 4.5, 0.32)]
# mark bbox: x 15.5..89, y 15..76.5 ; centre (52.25, 45.75)

def draw_mark(img, box_x, box_y, box_size, color=GREEN):
    """Draw D1 dots scaled from the 100-box into (box_x, box_y, box_size)."""
    overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    s = box_size / 100.0
    for cx, cy, r, a in DOTS:
        d.ellipse([box_x + (cx - r) * s, box_y + (cy - r) * s,
                   box_x + (cx + r) * s, box_y + (cy + r) * s],
                  fill=color + (round(255 * a),))
    img.alpha_composite(overlay)

def centred_mark(img, frac, color=GREEN):
    """Place mark so its bbox centre = canvas centre; box = frac * min dimension."""
    W, H = img.size
    box = min(W, H) * frac
    # bbox centre in 100-box coords is (52.25, 45.75)
    x = W / 2 - 52.25 * box / 100
    y = H / 2 - 45.75 * box / 100
    draw_mark(img, x, y, box, color)

def render(size, bg, frac, color=GREEN, supersample=4):
    img = Image.new("RGBA", (size * supersample, size * supersample), bg)
    centred_mark(img, frac, color)
    return img.resize((size, size), Image.LANCZOS)

# --- SVGs (transparent, geometry identical to D1) ---
def svg(color_hex):
    circles = "".join(
        f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{color_hex}"'
        + (f' opacity="{a}"/>' if a < 1 else "/>")
        for cx, cy, r, a in DOTS)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" '
            f'role="img" aria-label="Pacer logo">{circles}</svg>\n')

for name, hex_ in [("pacer-logo.svg", "#22D39A"),
                   ("pacer-logo-white.svg", "#F5F8F6"),
                   ("pacer-logo-black.svg", "#0B0F0C")]:
    with open(os.path.join(OUT, name), "w") as f:
        f.write(svg(hex_))

# --- Rasters ---
# Avatar: full-bleed dark, mark box 72% -> bbox spans ~53% width, well inside circle crop
render(1024, BG, 0.72).convert("RGB").save(os.path.join(OUT, "pacer-avatar.png"))
# Transparent + on-dark logos
render(1024, (0, 0, 0, 0), 0.86).save(os.path.join(OUT, "pacer-logo-transparent.png"))
render(1024, BG, 0.80).convert("RGB").save(os.path.join(OUT, "pacer-logo-on-dark.png"))
# Favicons: dark rounded tile, mark pushed larger for legibility
for px in (64, 32):
    SS = 16
    img = Image.new("RGBA", (px * SS, px * SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, px * SS - 1, px * SS - 1], radius=px * SS * 0.22, fill=BG)
    centred_mark(img, 0.92)
    img.resize((px, px), Image.LANCZOS).save(os.path.join(OUT, f"pacer-favicon-{px}.png"))
Image.open(os.path.join(OUT, "pacer-favicon-64.png")).save(os.path.join(OUT, "pacer-favicon.png"))

# --- Lockups (mark + wordmark), 2048x640 ---
def lockup(bg, path):
    SS = 2
    W, H = 2048, 640
    img = Image.new("RGBA", (W * SS, H * SS), bg)
    # mark: 460px box, bbox-centred at x=330
    box = 460 * SS
    draw_mark(img, 330 * SS - 52.25 * box / 100, H * SS / 2 - 45.75 * box / 100, box)
    d = ImageDraw.Draw(img)
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 300 * SS)
    # tight tracking, vertically centred on text bbox
    text = "pacer"
    widths = [d.textlength(c, font=font) for c in text]
    track = -14 * SS
    total = sum(widths) + track * (len(text) - 1)
    bbox = d.textbbox((0, 0), text, font=font)
    x = 640 * SS
    y = H * SS / 2 - (bbox[1] + bbox[3]) / 2
    for c, w in zip(text, widths):
        d.text((x, y), c, font=font, fill=WHITE + (255,))
        x += w + track
    img.resize((W, H), Image.LANCZOS).save(path)

lockup(BG, os.path.join(OUT, "pacer-lockup-dark.png"))
lockup((0, 0, 0, 0), os.path.join(OUT, "pacer-lockup-transparent.png"))

# --- Circle-crop simulation preview (verification only, /tmp) ---
av = Image.open(os.path.join(OUT, "pacer-avatar.png")).convert("RGBA")
mask = Image.new("L", av.size, 0)
ImageDraw.Draw(mask).ellipse([0, 0, av.size[0], av.size[1]], fill=255)
circ = Image.new("RGBA", av.size, (40, 44, 42, 255))
circ.paste(av, (0, 0), mask)
circ.resize((512, 512), Image.LANCZOS).save("/tmp/pacer-avatar-circle-preview.png")

for f in sorted(os.listdir(OUT)):
    p = os.path.join(OUT, f)
    print(f, os.path.getsize(p), "bytes")
