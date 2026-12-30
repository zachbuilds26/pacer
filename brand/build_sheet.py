#!/usr/bin/env python3
"""Pacer logo concept sheet — hand-coded vector concepts, PIL render."""
import math, os
from PIL import Image, ImageDraw, ImageFont

OUT = os.path.dirname(os.path.abspath(__file__))
BG = (11, 15, 12)          # near-black green-tinted
CARD = (20, 27, 22)
GREEN = (34, 211, 154)     # #22D39A — matches Vibed terminal accent
VOLT = (166, 255, 62)      # #A6FF3E secondary energy
WHITE = (245, 248, 246)
GREY = (150, 163, 155)
S = 4  # supersample

def font(sz, bold=True):
    p = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else \
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
    return ImageFont.truetype(p, sz * S)

# ---- concept drawing: each takes draw, box (x,y,size), colour, bg colour ----
def sc(box, pts):
    x, y, s = box
    return [(x + px * s / 100, y + py * s / 100) for px, py in pts]

def rr(d, box, x0, y0, x1, y1, r, fill):
    x, y, s = box
    d.rounded_rectangle([x + x0*s/100, y + y0*s/100, x + x1*s/100, y + y1*s/100],
                        radius=r*s/100, fill=fill)

def concept_a(d, box, c, bg):  # Stride P — bold P, one chevron speed cut
    x, y, s = box
    rr(d, box, 24, 12, 78, 56, 22, c)                    # bowl block
    d.rectangle([x+24*s/100, y+12*s/100, x+42*s/100, y+88*s/100], fill=c)  # stem
    rr(d, box, 42, 27, 60, 41, 7, bg)                    # counter
    # single bold chevron cut through bowl right edge
    d.polygon(sc(box, [(70, 14), (80, 14), (68, 54), (58, 54)]), fill=bg)

def concept_b(d, box, c, bg):  # Leader + follower chevrons
    d.polygon(sc(box, [(18, 22), (38, 22), (62, 50), (38, 78), (18, 78), (42, 50)]),
              fill=tuple(int(v*0.45) for v in c) if c == GREEN else (120, 128, 122))
    d.polygon(sc(box, [(46, 14), (68, 14), (94, 50), (68, 86), (46, 86), (72, 50)]), fill=c)

def concept_c(d, box, c, bg):  # Geometric hare head, ears swept back
    dark = tuple(int(v*0.55) for v in c) if c == GREEN else (140, 148, 142)
    # two thick parallel ears swept back-left
    d.polygon(sc(box, [(54, 30), (12, 16), (14, 6), (60, 18)]), fill=c)
    d.polygon(sc(box, [(56, 40), (20, 32), (22, 22), (62, 28)]), fill=dark)
    # sleek head profile facing right, pointed muzzle
    d.polygon(sc(box, [(46, 24), (70, 26), (94, 48), (90, 58), (68, 62),
                       (66, 82), (46, 88), (34, 68), (36, 40)]), fill=c)
    x, y, s = box
    d.ellipse([x+64*s/100, y+42*s/100, x+72*s/100, y+50*s/100], fill=bg)  # eye

def concept_d(d, box, c, bg):  # Comet — leader dot + follower trail arc
    x, y, s = box
    d.ellipse([x+58*s/100, y+14*s/100, x+90*s/100, y+46*s/100], fill=c)
    for cx, cy, r, a in [(46, 44, 11, .75), (30, 62, 8.5, .55), (18, 79, 6, .38)]:
        col = tuple(int(bg[i] + (c[i]-bg[i])*a) for i in range(3))
        d.ellipse([x+(cx-r)*s/100, y+(cy-r)*s/100, x+(cx+r)*s/100, y+(cy+r)*s/100], fill=col)

def concept_e(d, box, c, bg):  # Footfalls — slanted stride capsules + leader dot
    for i, (cx, cy, ln) in enumerate([(24, 74, 30), (46, 58, 38), (68, 42, 46)]):
        col = c if i == 2 else tuple(int(bg[j] + (c[j]-bg[j])*(0.45+0.25*i)) for j in range(3))
        # capsule slanted ~65 degrees: polygon with round ends via thick line
        x, y, s = box
        d.line([x+(cx-6)*s/100, y+(cy+ln/2)*s/100, x+(cx+6)*s/100, y+(cy-ln/2)*s/100],
               fill=col, width=int(13*s/100))
        for ex, ey in [(cx-6, cy+ln/2), (cx+6, cy-ln/2)]:
            d.ellipse([x+(ex-6.5)*s/100, y+(ey-6.5)*s/100, x+(ex+6.5)*s/100, y+(ey+6.5)*s/100], fill=col)
    x, y, s = box
    d.ellipse([x+76*s/100, y+8*s/100, x+94*s/100, y+26*s/100], fill=VOLT if c == GREEN else c)

def concept_f(d, box, c, bg):  # Track lanes — two broken oval lanes, arrowhead front
    x, y, s = box
    d.arc([x+8*s/100, y+18*s/100, x+92*s/100, y+82*s/100], start=40, end=320,
          fill=c, width=int(11*s/100))
    inner = tuple(int(bg[j] + (c[j]-bg[j])*0.5) for j in range(3))
    d.arc([x+26*s/100, y+33*s/100, x+74*s/100, y+67*s/100], start=40, end=320,
          fill=inner, width=int(9*s/100))
    d.polygon(sc(box, [(76, 28), (98, 50), (76, 72), (83, 50)]), fill=VOLT if c == GREEN else c)

CONCEPTS = [
    ("A · Stride P", "Bold P cut by speed chevrons — the initial, moving.", concept_a),
    ("B · Leader + Follower", "Two chevrons, one pace-setter, one copying. The product in one shape.", concept_b),
    ("C · Hare", "Geometric hare, ears swept back — mascot energy like the category leaders.", concept_c),
    ("D · Comet Trail", "Leader dot with followers trailing — copy trading as motion.", concept_d),
    ("E · Footfalls", "Stride bars rising to the leader dot — pace, steps, progress.", concept_e),
    ("F · Track Ring", "Broken running-track oval with arrowhead — the race, owned.", concept_f),
]

W, H = 1800, 1420
img = Image.new("RGB", (W*S, H*S), BG)
d = ImageDraw.Draw(img)
d.text((70*S, 48*S), "PACER — logo concepts", font=font(52), fill=WHITE)
d.text((70*S, 118*S), "Follow the pace-setters · pick a direction, we refine the winner",
       font=font(26, False), fill=GREY)

cw, ch, gx, gy, x0, y0 = 540, 560, 30, 30, 70, 190
for i, (name, idea, fn) in enumerate(CONCEPTS):
    cx = x0 + (i % 3) * (cw + gx)
    cy = y0 + (i // 3) * (ch + gy)
    d.rounded_rectangle([cx*S, cy*S, (cx+cw)*S, (cy+ch)*S], radius=28*S, fill=CARD)
    # large colour mark
    fn(d, ((cx+90)*S, (cy+36)*S, 300*S), GREEN, CARD)
    # mono white
    fn(d, ((cx+418)*S, (cy+52)*S, 92*S), WHITE, CARD)
    d.text(((cx+418)*S, (cy+158)*S), "mono", font=font(19, False), fill=GREY)
    # 32px avatar preview (true 32px, on dark circle) + 64px
    for j, px in enumerate((64, 32)):
        ax, ay = cx + 418, cy + 205 + j * 92
        d.ellipse([ax*S, ay*S, (ax+px)*S, (ay+px)*S], fill=(8, 10, 9))
        fn(d, ((ax+px*0.14)*S, (ay+px*0.14)*S, px*0.72*S), GREEN, (8, 10, 9))
        d.text(((ax+76)*S, (ay+px//2-12)*S), f"{px}px", font=font(19, False), fill=GREY)
    d.text(((cx+36)*S, (cy+372)*S), name, font=font(34), fill=WHITE)
    # wrap idea
    words, lines, cur = idea.split(), [], ""
    for w in words:
        if d.textlength(cur + " " + w, font=font(23, False)) > (cw-72)*S:
            lines.append(cur); cur = w
        else:
            cur = (cur + " " + w).strip()
    lines.append(cur)
    for k, ln in enumerate(lines):
        d.text(((cx+36)*S, (cy+428+k*34)*S), ln, font=font(23, False), fill=GREY)

img = img.resize((W, H), Image.LANCZOS)
img.save(os.path.join(OUT, "pacer-logo-concepts.png"))
print("sheet saved", img.size)
