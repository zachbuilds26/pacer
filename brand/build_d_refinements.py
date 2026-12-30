#!/usr/bin/env python3
"""Pacer logo D · Comet Trail refinements — hand-coded geometry, PIL render + SVG export."""
import math, os
from PIL import Image, ImageDraw, ImageFont

OUT = os.path.dirname(os.path.abspath(__file__))
BG = (11, 15, 12)          # #0B0F0C
CARD = (20, 27, 22)
GREEN = (34, 211, 154)     # #22D39A
VOLT = (166, 255, 62)      # #A6FF3E
WHITE = (245, 248, 246)
GREY = (150, 163, 155)
S = 4

def font(sz, bold=True):
    p = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else \
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
    return ImageFont.truetype(p, sz * S)

def blend(bg, c, a):
    return tuple(int(bg[i] + (c[i] - bg[i]) * a) for i in range(3))

def rot(pts, cx, cy, deg):
    t = math.radians(deg)
    return [(cx + (x-cx)*math.cos(t) - (y-cy)*math.sin(t),
             cy + (x-cx)*math.sin(t) + (y-cy)*math.cos(t)) for x, y in pts]

# Each variant: list of shapes in a 100x100 box.
#   ("dot", cx, cy, r, alpha, role)   role: "main" | "volt"
#   ("poly", [(x,y)...], alpha, role)
ARROW = rot([(58, 14), (90, 30), (58, 46), (67, 30)], 73, 30, -30)

VARIANTS = [
    ("D1 · Polished", "Original D, spacing and fade rhythm perfected.",
     [("dot", 74, 30, 15, 1.0, "main"), ("dot", 49, 46, 10, .72, "main"),
      ("dot", 32, 60, 7, .50, "main"), ("dot", 20, 72, 4.5, .32, "main")]),
    ("D2 · Growth Arc", "Trail curves upward — the copy line bends toward profit.",
     [("dot", 76, 24, 14.5, 1.0, "main"), ("dot", 52, 34, 10, .72, "main"),
      ("dot", 34, 50, 7, .50, "main"), ("dot", 22, 70, 4.5, .32, "main")]),
    ("D3 · Arrow Tip", "Leader becomes a chevron arrowhead — direction plus speed.",
     [("poly", ARROW, 1.0, "main"), ("dot", 47, 47, 9, .70, "main"),
      ("dot", 31, 62, 6.5, .50, "main"), ("dot", 19, 75, 4.5, .32, "main")]),
    ("D4 · Dotted P", "Dots quietly form a P — initial hidden in the trail.",
     [("dot", 70, 25, 13.5, 1.0, "main"), ("dot", 48, 19, 7.5, .70, "main"),
      ("dot", 29, 27, 7.5, .60, "main"), ("dot", 50, 41, 7, .55, "main"),
      ("dot", 29, 50, 7.5, .48, "main"), ("dot", 29, 73, 7.5, .34, "main")]),
    ("D5 · Bold Three", "Only three dots, bigger — maximum survival at avatar size.",
     [("dot", 70, 30, 17, 1.0, "main"), ("dot", 42, 53, 12, .65, "main"),
      ("dot", 21, 75, 8, .40, "main")]),
    ("D6 · Volt Leader", "Volt pace-setter, green followers — energy pop.",
     [("dot", 74, 30, 15, 1.0, "volt"), ("dot", 49, 46, 10, .72, "main"),
      ("dot", 32, 60, 7, .50, "main"), ("dot", 20, 72, 4.5, .32, "main")]),
]

def draw_variant(d, box, shapes, main, bg):
    x, y, s = box
    for sh in shapes:
        if sh[0] == "dot":
            _, cx, cy, r, a, role = sh
            base = VOLT if (role == "volt" and main == GREEN) else main
            d.ellipse([x+(cx-r)*s/100, y+(cy-r)*s/100, x+(cx+r)*s/100, y+(cy+r)*s/100],
                      fill=blend(bg, base, a))
        else:
            _, pts, a, role = sh
            base = VOLT if (role == "volt" and main == GREEN) else main
            d.polygon([(x+px*s/100, y+py*s/100) for px, py in pts], fill=blend(bg, base, a))

# ---- SVG export (same geometry) ----
def svg_for(shapes):
    parts = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
             '<rect width="100" height="100" rx="22" fill="#0B0F0C"/>']
    for sh in shapes:
        if sh[0] == "dot":
            _, cx, cy, r, a, role = sh
            fill = "#A6FF3E" if role == "volt" else "#22D39A"
            op = '' if a == 1 else f' opacity="{a}"'
            parts.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{fill}"{op}/>')
        else:
            _, pts, a, role = sh
            fill = "#A6FF3E" if role == "volt" else "#22D39A"
            p = " ".join(f"{px:.1f},{py:.1f}" for px, py in pts)
            parts.append(f'<polygon points="{p}" fill="{fill}"/>')
    parts.append("</svg>")
    return "".join(parts)

for i, (name, idea, shapes) in enumerate(VARIANTS, 1):
    slug = name.split("·")[1].strip().lower().replace(" ", "-")
    with open(os.path.join(OUT, f"concept-d{i}-{slug}.svg"), "w") as f:
        f.write(svg_for(shapes))

# ---- sheet ----
W, H = 1800, 1780
img = Image.new("RGB", (W*S, H*S), BG)
d = ImageDraw.Draw(img)
d.text((70*S, 48*S), "PACER — D · Comet Trail refinements", font=font(52), fill=WHITE)
d.text((70*S, 118*S), "Follow the pace-setters · six ways to polish the winner, pick one",
       font=font(26, False), fill=GREY)

cw, ch, gx, gy, x0, y0 = 540, 560, 30, 30, 70, 190
for i, (name, idea, shapes) in enumerate(VARIANTS):
    cx = x0 + (i % 3) * (cw + gx)
    cy = y0 + (i // 3) * (ch + gy)
    d.rounded_rectangle([cx*S, cy*S, (cx+cw)*S, (cy+ch)*S], radius=28*S, fill=CARD)
    draw_variant(d, ((cx+90)*S, (cy+36)*S, 300*S), shapes, GREEN, CARD)
    draw_variant(d, ((cx+418)*S, (cy+52)*S, 92*S), shapes, WHITE, CARD)
    d.text(((cx+418)*S, (cy+158)*S), "mono", font=font(19, False), fill=GREY)
    for j, px in enumerate((64, 32)):
        ax, ay = cx + 404, cy + 205 + j * 92
        d.ellipse([ax*S, ay*S, (ax+px)*S, (ay+px)*S], fill=(8, 10, 9))
        draw_variant(d, ((ax+px*0.14)*S, (ay+px*0.14)*S, px*0.72*S), shapes, GREEN, (8, 10, 9))
        d.text(((ax+72)*S, (ay+px//2-12)*S), f"{px}px", font=font(19, False), fill=GREY)
    d.text(((cx+36)*S, (cy+372)*S), name, font=font(34), fill=WHITE)
    words, lines, cur = idea.split(), [], ""
    for w in words:
        if d.textlength(cur + " " + w, font=font(23, False)) > (cw-72)*S:
            lines.append(cur); cur = w
        else:
            cur = (cur + " " + w).strip()
    lines.append(cur)
    for k, ln in enumerate(lines):
        d.text(((cx+36)*S, (cy+428+k*34)*S), ln, font=font(23, False), fill=GREY)

# ---- bottom row: D1 as Telegram avatar mock + wordmark lockup ----
ly = y0 + 2 * (ch + gy) + 10
d.rounded_rectangle([x0*S, ly*S, (W-70)*S, (ly+330)*S], radius=28*S, fill=CARD)
d.text(((x0+36)*S, (ly+28)*S), "D1 in the wild — Telegram avatar + wordmark lockup",
       font=font(26), fill=WHITE)
shapes = VARIANTS[0][2]
# avatar mock
ax, ay, apx = x0 + 50, ly + 105, 150
d.ellipse([ax*S, ay*S, (ax+apx)*S, (ay+apx)*S], fill=(8, 10, 9))
draw_variant(d, ((ax+apx*0.14)*S, (ay+apx*0.14)*S, apx*0.72*S), shapes, GREEN, (8, 10, 9))
d.text(((ax+185)*S, (ay+8)*S), "Pacer", font=font(38), fill=WHITE)
d.text(((ax+185)*S, (ay+58)*S), "@PacerTradeBot", font=font(24, False), fill=GREY)
# message bubble
bx, by, bw, bh = ax + 185, ay + 102, 560, 84
d.rounded_rectangle([bx*S, by*S, (bx+bw)*S, (by+bh)*S], radius=20*S, fill=(28, 38, 32))
d.text(((bx+24)*S, (by+16)*S), "Pace-setter bought $BONK — copy $25?", font=font(25, False), fill=WHITE)
d.text(((bx+24)*S, (by+50)*S), "Follow the pace-setters", font=font(21, False), fill=GREEN)
# lockup
lx = 1080
draw_variant(d, (lx*S, (ly+95)*S, 170*S), shapes, GREEN, CARD)
wx = lx + 195
for ch_ in "pacer":  # tight letter-spacing
    d.text((wx*S, (ly+118)*S), ch_, font=font(96), fill=WHITE)
    wx += int(d.textlength(ch_, font=font(96)) / S) - 6
d.text(((lx+200)*S, (ly+238)*S), "FOLLOW THE PACE-SETTERS", font=font(21), fill=GREY)

img = img.resize((W, H), Image.LANCZOS)
img.save(os.path.join(OUT, "pacer-logo-d-refinements.png"))
print("sheet saved", img.size)
