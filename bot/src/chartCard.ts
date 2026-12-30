/**
 * Pacer branded chart card: 1200x675 PNG rendered server-side from
 * SVG via @resvg/resvg-js (same pipeline as shareCard.ts). Candles
 * come from the Vibed terminal API (GET /tokens/{mint}/candles) —
 * real market data only; callers send a plain "chart unavailable"
 * message when fewer than two valid candles come back, never a
 * card with invented prices.
 *
 * Token symbol/name are attacker-controlled: XML-escaped + clamped.
 */
import { InlineKeyboard } from "grammy";
import {
  clampLabel,
  escapeHtml,
  formatSignedPct,
  formatUsd,
  shortenAddress,
  tokenLabel,
} from "./format.js";
import { DISPLAY_FONT, SMALL_FONT } from "./fonts.js";
import { addNavRow } from "./nav.js";
import { CARD_HEIGHT, CARD_WIDTH, escapeXml, renderCardPng } from "./shareCard.js";
import { formatPriceUsd } from "./tokenCard.js";

export { renderCardPng };

export type ChartTimeframe = "1h" | "4h" | "1D";
export const CHART_TIMEFRAMES: ChartTimeframe[] = ["1h", "4h", "1D"];

export interface Candle {
  /** Unix seconds. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
}

const BG = "#0B0F0C";
const PANEL = "#10160F";
const GREEN = "#22D39A";
const VOLT = "#A6FF3E";
const RED = "#FF5C5C";
const WHITE = "#FFFFFF";
const MUTED = "#9FB3A8";
const GRID = "#223028";
const FONT = SMALL_FONT;
const DISPLAY = DISPLAY_FONT;

/**
 * Defensively parse a candles API payload ({candles:[{t,o,h,l,c,v}]},
 * oldest first). Invalid entries are dropped; result is sorted by
 * time and de-duplicated. Numbers may arrive as strings.
 */
export function parseCandles(raw: unknown): Candle[] {
  const list =
    raw && typeof raw === "object" && Array.isArray((raw as { candles?: unknown }).candles)
      ? ((raw as { candles: unknown[] }).candles)
      : Array.isArray(raw)
        ? raw
        : [];
  const num = (v: unknown): number =>
    typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
  const byTime = new Map<number, Candle>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const t = num(e.t);
    const o = num(e.o);
    const h = num(e.h);
    const l = num(e.l);
    const c = num(e.c);
    const v = num(e.v);
    if (![t, o, h, l, c].every((n) => Number.isFinite(n) && n > 0)) continue;
    if (h < Math.max(o, c) || l > Math.min(o, c) || h < l) continue;
    byTime.set(t, { t, o, h, l, c, v: Number.isFinite(v) && v >= 0 ? v : null });
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/** Parse an OHLCV list payload: [[t,o,h,l,c,v], ...] (newest first ok). */
export function parseOhlcvList(raw: unknown): Candle[] {
  const list =
    raw && typeof raw === "object"
      ? ((raw as { data?: { attributes?: { ohlcv_list?: unknown } } }).data
          ?.attributes?.ohlcv_list ?? [])
      : [];
  if (!Array.isArray(list)) return [];
  return parseCandles({
    candles: list
      .filter(Array.isArray)
      .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })),
  });
}

/** Parse a Jupiter datapi charts payload:
 * {candles:[{time,open,high,low,close,volume}]} oldest first. */
export function parseJupiterCandles(raw: unknown): Candle[] {
  const list =
    raw && typeof raw === "object" && Array.isArray((raw as { candles?: unknown }).candles)
      ? ((raw as { candles: unknown[] }).candles)
      : [];
  return parseCandles({
    candles: list
      .filter((e) => e && typeof e === "object")
      .map((e) => {
        const c = e as Record<string, unknown>;
        return { t: c.time, o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume };
      }),
  });
}

/**
 * Keyless candles from Jupiter's public data API (datapi.jup.ag
 * /v2/charts). Verified live 2026-12-27: sequential pastes for
 * fresh pump tokens return 200 in <1s with no rate-limit, while
 * the terminal candles endpoint 502s and the DEX fallback below
 * 429s from shared hosting IPs. One retry on 429/5xx. [] on
 * failure, reason logged (no secrets in the URL).
 */
export async function fetchJupiterCandles(
  mint: string,
  timeframe: ChartTimeframe,
  fetchImpl: typeof fetch = fetch,
): Promise<Candle[]> {
  const interval =
    timeframe === "1D" ? "1_DAY" : timeframe === "4h" ? "4_HOUR" : "1_HOUR";
  const url =
    `https://datapi.jup.ag/v2/charts/${encodeURIComponent(mint)}` +
    `?interval=${interval}&to=${Date.now()}&candles=100&type=price&quote=usd`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) return parseJupiterCandles(await res.json());
      console.error(`chart jupiter HTTP ${res.status} mint=${mint} attempt=${attempt}`);
      if (res.status !== 429 && res.status < 500) return [];
    } catch (err) {
      console.error(
        `chart jupiter failed mint=${mint}: ${err instanceof Error ? err.name : "unknown"}`,
      );
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 1_500));
  }
  return [];
}

/**
 * Fallback real candles from a public DEX data API when the primary
 * terminal source returns none (timeout/blocked/new token). Picks
 * the token's top pool, then its OHLCV. Best-effort: [] on failure,
 * reason logged server-side (no secrets in either URL).
 */
let geckoChain: Promise<unknown> = Promise.resolve();
let geckoLastAt = 0;
/** Pace fallback API calls: free tier rate-limits hard (429) when
 * sequential pastes fire pools+ohlcv back-to-back — the live bug
 * where only the first chart landed. Serialize + min interval. */
function geckoFetch(url: string, fetchImpl: typeof fetch): Promise<Response> {
  const run = geckoChain.then(async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const wait = Math.max(0, geckoLastAt + 2_100 - Date.now());
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      geckoLastAt = Date.now();
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(8_000) });
      if (res.status !== 429 || attempt === 3) return res;
      const retryAfter = Number(res.headers.get("retry-after"));
      const backoff =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 20_000)
          : 3_000 * (attempt + 1);
      console.error(`chart fallback 429, retry in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
    }
    throw new Error("unreachable");
  });
  geckoChain = run.catch(() => {});
  return run;
}

export async function fetchFallbackCandles(
  mint: string,
  timeframe: ChartTimeframe,
  fetchImpl: typeof fetch = fetch,
  poolHint: string | null = null,
): Promise<Candle[]> {
  const tf =
    timeframe === "1D"
      ? "day?aggregate=1&limit=90"
      : timeframe === "4h"
        ? "hour?aggregate=4&limit=168"
        : "hour?aggregate=1&limit=168";
  try {
    let pool = poolHint;
    if (!pool) {
      const poolsRes = await geckoFetch(
        `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(mint)}/pools`,
        fetchImpl,
      );
      if (!poolsRes.ok) {
        console.error(`chart fallback pools HTTP ${poolsRes.status} mint=${mint}`);
        return [];
      }
      const pools = (await poolsRes.json()) as {
        data?: { attributes?: { address?: string } }[];
      };
      pool = pools.data?.[0]?.attributes?.address ?? null;
      if (!pool) return [];
    }
    const res = await geckoFetch(
      `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(pool)}/ohlcv/${tf}`,
      fetchImpl,
    );
    if (!res.ok) {
      console.error(`chart fallback ohlcv HTTP ${res.status} mint=${mint}`);
      return [];
    }
    return parseOhlcvList(await res.json());
  } catch (err) {
    console.error(
      `chart fallback failed mint=${mint}: ${err instanceof Error ? err.name : "unknown"}`,
    );
    return [];
  }
}

/**
 * Aggregate candles down to at most `max` buckets (OHLC-preserving).
 * Default 42 bars: few enough that every candle body renders wide
 * and readable like a real trading chart, never a thin line.
 */
export function downsampleCandles(candles: Candle[], max = 42): Candle[] {
  if (candles.length <= max) return candles;
  const bucket = Math.ceil(candles.length / max);
  const out: Candle[] = [];
  for (let i = 0; i < candles.length; i += bucket) {
    const slice = candles.slice(i, i + bucket);
    out.push({
      t: slice[0]!.t,
      o: slice[0]!.o,
      h: Math.max(...slice.map((x) => x.h)),
      l: Math.min(...slice.map((x) => x.l)),
      c: slice[slice.length - 1]!.c,
      v: slice.every((x) => x.v !== null)
        ? slice.reduce((sum, x) => sum + (x.v ?? 0), 0)
        : null,
    });
  }
  return out;
}

/**
 * Candles actually drawn: the most recent `max` RAW candles.
 * Aggregating a long history into buckets merges each bucket's
 * extremes, producing tiny bodies with huge wicks ("dragon"
 * candles); raw recent candles keep bodies dominant.
 */
export function selectChartCandles(candles: Candle[], max = 42): Candle[] {
  return candles.length <= max ? candles : candles.slice(-max);
}

export interface ChartGeometry {
  min: number;
  max: number;
  /** Price → SVG y coordinate inside the plot area. */
  y: (price: number) => number;
  /** Candle index → centre x coordinate. */
  x: (index: number) => number;
  candleWidth: number;
}

export const PLOT = { left: 64, right: 1010, top: 268, bottom: 528 };

export type PlotArea = typeof PLOT;

/** Pure plot math (unit-tested): padded price range, linear scales. */
export function chartGeometry(
  candles: Candle[],
  plot: PlotArea = PLOT,
): ChartGeometry {
  const rawMin = Math.min(...candles.map((c) => c.l));
  const rawMax = Math.max(...candles.map((c) => c.h));
  const span = rawMax - rawMin || rawMax * 0.02 || 1;
  const min = rawMin - span * 0.08;
  const max = rawMax + span * 0.08;
  const width = plot.right - plot.left;
  const step = width / Math.max(candles.length, 1);
  return {
    min,
    max,
    y: (price) =>
      plot.bottom - ((price - min) / (max - min)) * (plot.bottom - plot.top),
    x: (index) => plot.left + step * (index + 0.5),
    // Body fills most of its slot so candles read as solid blocks.
    candleWidth: Math.max(8, Math.min(30, step * 0.78)),
  };
}

/** % move across the shown window: first open → last close. */
export function windowChangePct(candles: Candle[]): number | null {
  if (candles.length < 2) return null;
  const first = candles[0]!.o;
  const last = candles[candles.length - 1]!.c;
  return first > 0 ? ((last - first) / first) * 100 : null;
}

function cleanLabel(raw: string | null | undefined, max: number): string {
  const cleaned = (raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return escapeXml(clampLabel(cleaned, max));
}

function cometMark(x: number, y: number, scale: number): string {
  return (
    `<g transform="translate(${x} ${y}) scale(${scale})">` +
    `<circle cx="74" cy="30" r="15" fill="${GREEN}"/>` +
    `<circle cx="49" cy="46" r="10" fill="${GREEN}" opacity="0.72"/>` +
    `<circle cx="32" cy="60" r="7" fill="${GREEN}" opacity="0.5"/>` +
    `<circle cx="20" cy="72" r="4.5" fill="${GREEN}" opacity="0.32"/>` +
    `</g>`
  );
}

export interface ChartCardData {
  symbol: string | null;
  name?: string | null;
  mint: string;
  timeframe: ChartTimeframe;
  candles: Candle[];
  priceUsd: number | null;
  priceChange24hPct: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
}

export interface ChartCardOptions {
  /**
   * "minimal" = the auto chart sent with a pasted CA: Pacer branding
   * + candles only, token info in the stats row under the candles.
   * "full" (default) = deeper view opened from the token card's
   * 📈 Chart button, with timeframe + price header.
   */
  variant?: "full" | "minimal";
}

export function chartCardSvg(
  data: ChartCardData,
  options: ChartCardOptions = {},
): string {
  const minimal = options.variant === "minimal";
  // Restored plot proportions (tall plot, bodies dominant) under
  // the big ticker/price header.
  const plot: PlotArea = { ...PLOT, top: 276, bottom: 540 };
  const candles = selectChartCandles(data.candles);
  const geo = chartGeometry(candles, plot);
  const change = windowChangePct(candles);
  const up = (change ?? 0) >= 0;
  const symbol = cleanLabel(data.symbol, 14) || escapeXml(shortenAddress(data.mint));
  const name = cleanLabel(data.name, 34);
  const title = data.symbol ? `$${symbol}` : symbol;
  const price =
    data.priceUsd !== null && data.priceUsd > 0
      ? data.priceUsd
      : candles[candles.length - 1]!.c;

  // Gridlines + right-hand price labels (max / mid / min of plot).
  const grid = [geo.max, (geo.max + geo.min) / 2, geo.min]
    .map((p) => {
      const y = geo.y(p).toFixed(1);
      return (
        `<line x1="${plot.left}" y1="${y}" x2="${plot.right}" y2="${y}" stroke="${GRID}" stroke-width="1.5"/>` +
        `<text x="${plot.right + 14}" y="${(geo.y(p) + 8).toFixed(1)}" font-family="${FONT}" font-size="24" fill="${MUTED}">${escapeXml(formatPriceUsd(p))}</text>`
      );
    })
    .join("");

  const bars = candles
    .map((candle, i) => {
      const rising = candle.c >= candle.o;
      const colour = rising ? GREEN : RED;
      const cx = geo.x(i);
      // Proper candle body: minimum height so doji/flat candles still
      // render as a visible block, centred on the open/close midpoint.
      const bodyHeight = Math.max(7, Math.abs(geo.y(candle.o) - geo.y(candle.c)));
      const bodyCentre = (geo.y(candle.o) + geo.y(candle.c)) / 2;
      const bodyTop = bodyCentre - bodyHeight / 2;
      return (
        `<line x1="${cx.toFixed(1)}" y1="${geo.y(candle.h).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${geo.y(candle.l).toFixed(1)}" stroke="${colour}" stroke-width="3.5" stroke-linecap="round"/>` +
        `<rect x="${(cx - geo.candleWidth / 2).toFixed(1)}" y="${bodyTop.toFixed(1)}" width="${geo.candleWidth.toFixed(1)}" height="${bodyHeight.toFixed(1)}" rx="3" fill="${colour}"/>`
      );
    })
    .join("");

  const stats: string[] = [];
  if (data.marketCapUsd !== null && data.marketCapUsd > 0) {
    stats.push(`Mcap ${formatUsd(data.marketCapUsd)}`);
  }
  if (data.liquidityUsd !== null && data.liquidityUsd > 0) {
    stats.push(`Liquidity ${formatUsd(data.liquidityUsd)}`);
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}">` +
    `<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="${BG}"/>` +
    `<rect x="0" y="0" width="${CARD_WIDTH}" height="10" fill="${GREEN}"/>` +
    cometMark(56, 34, 0.72) +
    `<text x="146" y="92" font-family="${DISPLAY}" font-size="40" font-weight="800" letter-spacing="5" fill="${WHITE}">PACER</text>` +
    (minimal
      ? ""
      : `<text x="1136" y="92" text-anchor="end" font-family="${FONT}" font-size="36" font-weight="700" fill="${GREEN}">${escapeXml(data.timeframe.toUpperCase())}</text>`) +
    `<text x="64" y="196" font-family="${DISPLAY}" font-size="76" font-weight="800" fill="${WHITE}">${title}</text>` +
    (name && name !== symbol
      ? `<text x="66" y="240" font-family="${FONT}" font-size="32" fill="${MUTED}">${name}</text>`
      : "") +
    `<text x="1136" y="196" text-anchor="end" font-family="${DISPLAY}" font-size="68" font-weight="800" fill="${WHITE}">${escapeXml(formatPriceUsd(price))}</text>` +
    (data.priceChange24hPct !== null && Number.isFinite(data.priceChange24hPct)
      ? `<text x="1136" y="244" text-anchor="end" font-family="${FONT}" font-size="38" font-weight="700" fill="${data.priceChange24hPct >= 0 ? GREEN : RED}">${escapeXml(formatSignedPct(data.priceChange24hPct))} <tspan font-size="28" font-weight="normal" fill="${MUTED}">24h</tspan></text>`
      : change !== null
        ? `<text x="1136" y="244" text-anchor="end" font-family="${FONT}" font-size="38" font-weight="700" fill="${up ? GREEN : RED}">${escapeXml(formatSignedPct(change))} <tspan font-size="28" font-weight="normal" fill="${MUTED}">this window</tspan></text>`
        : "") +
    `<rect x="${plot.left - 14}" y="${plot.top - 18}" width="${plot.right - plot.left + 28}" height="${plot.bottom - plot.top + 36}" rx="16" fill="${PANEL}"/>` +
    grid +
    bars +
    (stats.length > 0
      ? `<text x="64" y="584" font-family="${FONT}" font-size="30" fill="${MUTED}">${escapeXml(stats.join("   ·   "))}</text>`
      : "") +
    `<text x="64" y="634" font-family="${FONT}" font-size="32" font-weight="600" fill="${GREEN}">@PacerTradeBot</text>` +
    `<text x="1136" y="634" text-anchor="end" font-family="${FONT}" font-size="28" font-style="italic" fill="${MUTED}">Follow the pace-setters</text>` +
    `</svg>`
  );
}

export interface ChartPhotoMeta {
  symbol: string | null;
  name: string | null;
  priceUsd: number | null;
  priceChange24hPct: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  pairAddress?: string | null;
}

/**
 * Caption under the chart photo: token information only (symbol,
 * price, 24h, mcap, liquidity). Missing values are omitted, never
 * invented. Symbol/name are attacker-controlled: escaped + clamped.
 */

/**
 * Timeframe controls for the deeper chart view opened from the
 * token card's 📈 Chart button. The auto chart sent with a pasted
 * CA carries NO buttons — callers pass controls=false there.
 */
export function chartControlsKeyboard(
  intentId: string,
  timeframe: ChartTimeframe,
  mint: string,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const tf of CHART_TIMEFRAMES) {
    keyboard.text(
      tf === timeframe ? `✅ ${tf.toUpperCase()}` : tf.toUpperCase(),
      `chart:${intentId}:${tf}`,
    );
  }
  keyboard
    .row()
    .text("🔄 Refresh", `chart:${intentId}:${timeframe}`)
    .url("🌐 Full chart", `https://dexscreener.com/solana/${mint}`);
  addNavRow(keyboard);
  return keyboard;
}
