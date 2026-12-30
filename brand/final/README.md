# Pacer — Brand Kit

**Mark:** D1 · Polished Comet Trail — a pace-setter dot with three fading
followers. Copy trading as motion: *follow the pace-setters.*
Chosen by Emmanuel, 2026-12-27. Geometry is final; do not redraw.

## Palette

| Name | Hex | Use |
| --- | --- | --- |
| Pace Black | `#0B0F0C` | Primary background (green-tinted near-black) |
| Pace Green | `#22D39A` | Primary mark / accent (matches Vibed terminal accent) |
| Volt | `#A6FF3E` | Sparing energy pop only — highlights, never the mark itself |
| Off-White | `#F5F8F6` | Wordmark and text on dark |

The trail fades at 100% → 72% → 50% → 32% opacity. Keep the fade;
it is part of the mark.

## Files

| File | What it is | Use for |
| --- | --- | --- |
| `pacer-logo.svg` | Colour mark, transparent | Web, docs, anywhere scalable |
| `pacer-logo-white.svg` | Mono off-white mark, transparent | Dark/photo backgrounds, single-colour print |
| `pacer-logo-black.svg` | Mono Pace Black mark, transparent | Light backgrounds |
| `pacer-avatar.png` | 1024×1024, mark on Pace Black | Telegram bot profile photo, social avatars (circle-crop safe) |
| `pacer-logo-transparent.png` | 1024×1024 colour mark, transparent | Slides, overlays, token listings needing PNG |
| `pacer-logo-on-dark.png` | 1024×1024 colour mark on Pace Black | App icon, square listings |
| `pacer-favicon-64.png` / `pacer-favicon-32.png` | Dark rounded tile | Browser favicon (`pacer-favicon.png` = 64px copy) |
| `pacer-lockup-dark.png` | 2048×640 mark + "pacer" wordmark on dark | Headers, banners, README, pitch deck |
| `pacer-lockup-transparent.png` | 2048×640 lockup, transparent (white wordmark) | Placing the lockup on dark surfaces |

Regenerate everything with `python3 ../build_final.py`.

## Usage

- **Clear space:** keep at least the leader dot's diameter of empty space
  on all sides of the mark.
- **Minimum size:** 24px for the mark alone; 96px wide for the lockup.
  Below that, use the favicon tile.
- **Backgrounds:** colour mark on Pace Black or similarly dark surfaces.
  On light surfaces use `pacer-logo-black.svg` (the green fade washes
  out on white).
- **Wordmark:** always lowercase **pacer**, bold sans, tight tracking.
  Tagline when needed: *Follow the pace-setters.*

## Don'ts

- Don't recolour the dots, remove the fade, or add extra dots.
- Don't rotate, flip, stretch, outline, or add shadows/glows.
- Don't place the colour mark on busy photos or mid-tone green.
- Don't set the wordmark in another case or font weight.
- Don't use Volt as the mark colour (that's variant D6, not the logo).
