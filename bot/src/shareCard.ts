/**
 * Pacer share cards (top trading bots style): 1200x675 PNG rendered
 * server-side from SVG via @resvg/resvg-js. Pure builders here;
 * bot.ts wires buttons/callbacks. Only real position/trade numbers
 * ever reach these builders — callers must not fabricate data, and
 * must send a plain message instead when a price is unavailable.
 *
 * Token symbol/name are attacker-controlled: always XML-escaped and
 * clamped before entering the SVG.
 */
import { Resvg } from "@resvg/resvg-js";
import { cardFontFiles, DISPLAY_FONT, SMALL_FONT } from "./fonts.js";
import { clampLabel, formatSignedPct, formatSignedUsd, formatUsd, shortenAddress } from "./format.js";

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 675;

const BG = "#0B0F0C";
const GREEN = "#22D39A";
const VOLT = "#A6FF3E";
const RED = "#FF5C5C";
const WHITE = "#FFFFFF";
const MUTED = "#9FB3A8";
const FONT = SMALL_FONT;
const DISPLAY = DISPLAY_FONT;

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cleanLabel(raw: string | null | undefined, max: number): string {
  const cleaned = (raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return escapeXml(clampLabel(cleaned, max));
}

/** Comet Trail mark (brand/final/pacer-logo.svg), scaled/translated. */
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


/**
 * Original Pacer comet mascot (original character, nothing copied):
 * the Comet Trail mark grown into a round comet head with a dotted
 * trail, simple face + arms. Profit = celebrating on a tall green
 * candle with confetti; loss = droopy under rain with a red candle;
 * buy = at the starting line holding a green flag. Drawn right side.
 */
export type MascotMood = "profit" | "loss" | "buy";

export function cometMascot(mood: MascotMood): string {
  const head = mood === "loss" ? "#7FB8A4" : GREEN;
  // candle behind mascot
  const candle =
    mood === "profit"
      ? `<rect x="1006" y="150" width="86" height="330" rx="14" fill="${GREEN}"/><rect x="1042" y="104" width="12" height="52" rx="6" fill="${VOLT}"/>`
      : mood === "loss"
        ? `<rect x="1006" y="300" width="86" height="180" rx="14" fill="${RED}"/><rect x="1042" y="472" width="12" height="44" rx="6" fill="${RED}"/>`
        : `<rect x="1018" y="330" width="70" height="150" rx="12" fill="${GREEN}" opacity="0.85"/><rect x="1047" y="296" width="11" height="40" rx="5" fill="${VOLT}"/>`;
  const extras =
    mood === "profit"
      ? // confetti
        `<g><circle cx="880" cy="150" r="9" fill="${VOLT}"/><circle cx="960" cy="96" r="7" fill="${GREEN}"/><rect x="900" y="230" width="16" height="8" rx="3" fill="${VOLT}" transform="rotate(30 908 234)"/><rect x="1120" y="180" width="16" height="8" rx="3" fill="${GREEN}" transform="rotate(-24 1128 184)"/><circle cx="1140" cy="110" r="8" fill="${VOLT}"/><rect x="850" y="320" width="14" height="7" rx="3" fill="${GREEN}" transform="rotate(48 857 323)"/></g>`
      : mood === "loss"
        ? // rain
          `<g stroke="#6FA8C9" stroke-width="7" stroke-linecap="round"><line x1="880" y1="120" x2="862" y2="168"/><line x1="960" y1="92" x2="942" y2="140"/><line x1="1140" y1="130" x2="1122" y2="178"/><line x1="900" y1="220" x2="882" y2="268"/><line x1="1150" y1="240" x2="1132" y2="288"/></g>`
        : // starting line
          `<g><rect x="852" y="492" width="300" height="14" fill="${WHITE}" opacity="0.85"/>${[0,1,2,3,4,5].map(i=>`<rect x="${852+i*50}" y="492" width="25" height="14" fill="${BG}"/>`).join("")}</g>`;
  const face =
    mood === "loss"
      ? `<circle cx="928" cy="330" r="9" fill="${BG}"/><circle cx="982" cy="330" r="9" fill="${BG}"/><path d="M 928 386 Q 955 366 982 386" stroke="${BG}" stroke-width="8" fill="none" stroke-linecap="round"/><path d="M 910 306 L 944 318 M 1000 306 L 966 318" stroke="${BG}" stroke-width="7" stroke-linecap="round"/>`
      : `<circle cx="928" cy="322" r="10" fill="${BG}"/><circle cx="982" cy="322" r="10" fill="${BG}"/><path d="M 922 352 Q 955 386 988 352" stroke="${BG}" stroke-width="9" fill="none" stroke-linecap="round"/>${mood==="profit"?`<circle cx="900" cy="348" r="12" fill="${VOLT}" opacity="0.8"/><circle cx="1010" cy="348" r="12" fill="${VOLT}" opacity="0.8"/>`:""}`;
  const arms =
    mood === "profit"
      ? `<path d="M 884 372 Q 836 330 828 272" stroke="${head}" stroke-width="22" fill="none" stroke-linecap="round"/><path d="M 1026 372 Q 1064 330 1049 286" stroke="${head}" stroke-width="22" fill="none" stroke-linecap="round"/>`
      : mood === "loss"
        ? `<path d="M 884 380 Q 848 424 842 466" stroke="${head}" stroke-width="22" fill="none" stroke-linecap="round"/><path d="M 1026 380 Q 1052 420 1050 458" stroke="${head}" stroke-width="22" fill="none" stroke-linecap="round"/>`
        : // holding flag pole up
          `<path d="M 884 372 Q 844 404 850 448" stroke="${head}" stroke-width="22" fill="none" stroke-linecap="round"/><path d="M 1026 366 Q 1078 330 1086 272" stroke="${head}" stroke-width="22" fill="none" stroke-linecap="round"/><line x1="1086" y1="272" x2="1086" y2="168" stroke="${WHITE}" stroke-width="9" stroke-linecap="round"/><path d="M 1086 168 L 1164 192 L 1086 220 Z" fill="${VOLT}"/>`;
  const trail =
    `<circle cx="852" cy="420" r="26" fill="${head}" opacity="0.55"/><circle cx="806" cy="452" r="18" fill="${head}" opacity="0.38"/><circle cx="772" cy="476" r="12" fill="${head}" opacity="0.24"/>`;
  const droop = mood === "loss" ? ` transform="rotate(6 955 350)"` : "";
  return `<g transform="translate(46 26) scale(0.94)">${extras}${candle}${trail}<g${droop}><circle cx="955" cy="345" r="88" fill="${head}"/>${arms}${face}</g></g>`;
}

function shell(body: string, mood: MascotMood = "buy"): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}">` +
    `<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="${BG}"/>` +
    `<rect x="0" y="0" width="${CARD_WIDTH}" height="10" fill="${GREEN}"/>` +
    cometMascot(mood) +
    // header: mark + PACER
    cometMark(56, 44, 0.92) +
    `<text x="168" y="112" font-family="${DISPLAY}" font-size="54" font-weight="800" letter-spacing="6" fill="${WHITE}">PACER</text>` +
    body +
    // footer
    `<text x="64" y="618" font-family="${FONT}" font-size="32" font-weight="600" fill="${GREEN}">@PacerTradeBot</text>` +
    `<text x="1136" y="618" text-anchor="end" font-family="${FONT}" font-size="28" font-style="italic" fill="${MUTED}">Follow the pace-setters</text>` +
    `</svg>`
  );
}

/** User share-card preferences (Settings → 📸 Share card). */
export interface ShareCardOptions {
  showWallet: boolean;
  /** Pacer wallet pubkey; shown shortened when showWallet is on. */
  walletAddress?: string | null;
  showProfitUsd: boolean;
  showPct: boolean;
  showEntryCurrent: boolean;
}

export const DEFAULT_SHARE_OPTIONS: ShareCardOptions = {
  showWallet: false,
  walletAddress: null,
  showProfitUsd: true,
  showPct: true,
  showEntryCurrent: true,
};

export type ShareToggle = "wallet" | "profit" | "pct" | "entry";

/**
 * Toggle one share option. Pure. Guard: $ profit and % can never
 * both be off (the card needs a headline) — attempting it returns
 * blocked=true with options unchanged.
 */
export function nextShareOptions(
  current: ShareCardOptions,
  toggle: ShareToggle,
): { options: ShareCardOptions; blocked: boolean } {
  const next = { ...current };
  if (toggle === "wallet") next.showWallet = !current.showWallet;
  if (toggle === "profit") next.showProfitUsd = !current.showProfitUsd;
  if (toggle === "pct") next.showPct = !current.showPct;
  if (toggle === "entry") next.showEntryCurrent = !current.showEntryCurrent;
  if (!next.showProfitUsd && !next.showPct) {
    return { options: current, blocked: true };
  }
  return { options: next, blocked: false };
}

/** Resolve partial options + enforce the both-off guard defensively. */
function resolveOptions(
  options?: Partial<ShareCardOptions>,
): ShareCardOptions {
  const resolved = { ...DEFAULT_SHARE_OPTIONS, ...options };
  if (!resolved.showProfitUsd && !resolved.showPct) {
    resolved.showPct = true;
  }
  return resolved;
}

function walletLine(options: ShareCardOptions): string | null {
  return options.showWallet && options.walletAddress
    ? `Wallet ${shortenAddress(options.walletAddress)}`
    : null;
}

export interface PnlCardData {
  symbol: string | null;
  name?: string | null;
  mint: string;
  /** Remaining cost basis (open) or original cost (realized sell). */
  costUsd: number;
  /** Current value (open) or proceeds (realized sell). */
  valueUsd: number;
  /** True when from a sell receipt (realized), false = live position. */
  realized: boolean;
}

export function pnlCardSvg(
  data: PnlCardData,
  options?: Partial<ShareCardOptions>,
): string {
  const opts = resolveOptions(options);
  const pnlUsd = data.valueUsd - data.costUsd;
  const pnlPct = data.costUsd > 0 ? (pnlUsd / data.costUsd) * 100 : 0;
  const up = pnlUsd >= 0;
  const colour = up ? GREEN : RED;
  const symbol = cleanLabel(data.symbol, 14) || escapeXml(shortenAddress(data.mint));
  const name = cleanLabel(data.name, 34);
  const title = data.symbol ? `$${symbol}` : symbol;
  // Headline is % when shown, else the $ profit takes its place.
  const headline = opts.showPct
    ? formatSignedPct(pnlPct)
    : formatSignedUsd(pnlUsd);
  const headlineSize =
    headline.length > 8 ? 104 : headline.length > 6 ? 128 : 148;
  let y = 468;
  const lines: string[] = [];
  if (opts.showPct && opts.showProfitUsd) {
    lines.push(
      `<text x="64" y="${y}" font-family="${DISPLAY}" font-size="52" font-weight="800" fill="${up ? VOLT : RED}">${escapeXml(formatSignedUsd(pnlUsd))}</text>`,
    );
    y += 72;
  }
  if (opts.showEntryCurrent) {
    lines.push(
      `<text x="64" y="${y}" font-family="${FONT}" font-size="34" fill="${MUTED}">${data.realized ? "Cost" : "In"} ${escapeXml(formatUsd(data.costUsd))}  ·  ${data.realized ? "Out" : "Now worth"} ${escapeXml(formatUsd(data.valueUsd))}</text>`,
    );
    y += 52;
  }
  const wallet = walletLine(opts);
  if (wallet) {
    lines.push(
      `<text x="64" y="${y}" font-family="${FONT}" font-size="30" fill="${MUTED}">${escapeXml(wallet)}</text>`,
    );
  }
  const body =
    `<text x="64" y="228" font-family="${FONT}" font-size="40" fill="${MUTED}">${data.realized ? "REALIZED PnL" : "POSITION PnL"} · ${title}${name && name !== symbol ? ` · ${name}` : ""}</text>` +
    `<text x="60" y="392" font-family="${DISPLAY}" font-size="${headlineSize}" font-weight="800" fill="${colour}">${escapeXml(headline)}</text>` +
    lines.join("");
  return shell(body, up ? "profit" : "loss");
}

export interface BuyCardData {
  symbol: string | null;
  name?: string | null;
  mint: string;
  usd: number;
  source: "copy" | "manual";
  marketCapUsd?: number | null;
  leaderWallet?: string | null;
}

export function buyCardSvg(
  data: BuyCardData,
  options?: Partial<ShareCardOptions>,
): string {
  const opts = resolveOptions(options);
  const symbol = cleanLabel(data.symbol, 14) || escapeXml(shortenAddress(data.mint));
  const name = cleanLabel(data.name, 34);
  const title = data.symbol ? `$${symbol}` : symbol;
  const verb = data.source === "copy" ? "COPIED" : "BOUGHT";
  const lines: string[] = [];
  if (data.marketCapUsd !== null && data.marketCapUsd !== undefined && data.marketCapUsd > 0) {
    lines.push(`Market cap at buy: ${formatUsd(data.marketCapUsd)}`);
  }
  if (data.source === "copy" && data.leaderWallet) {
    lines.push(`Following ${shortenAddress(data.leaderWallet)}`);
  }
  const wallet = walletLine(opts);
  if (wallet) lines.push(wallet);
  const body =
    `<text x="64" y="240" font-family="${FONT}" font-size="44" letter-spacing="4" fill="${MUTED}">${verb}</text>` +
    `<text x="60" y="372" font-family="${DISPLAY}" font-size="${title.length > 9 ? 64 : title.length > 6 ? 80 : 96}" font-weight="800" fill="${WHITE}">${escapeXml(formatUsd(data.usd))} <tspan fill="${GREEN}">of ${title}</tspan></text>` +
    (name && name !== symbol
      ? `<text x="64" y="436" font-family="${FONT}" font-size="38" fill="${MUTED}">${name}</text>`
      : "") +
    lines
      .map(
        (line, i) =>
          `<text x="64" y="${500 + i * 48}" font-family="${FONT}" font-size="34" fill="${MUTED}">${escapeXml(line)}</text>`,
      )
      .join("");
  return shell(body, "buy");
}

/** Render an SVG card string to PNG bytes (1200x675). */
export function renderCardPng(svg: string): Buffer {
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: CARD_WIDTH },
    font: {
      loadSystemFonts: false,
      fontFiles: cardFontFiles(),
      defaultFontFamily: SMALL_FONT,
    },
  });
  return Buffer.from(resvg.render().asPng());
}

/** Ownership gate: a share button only works for the record's owner. */
export function isShareOwner(
  record: { userTelegramId: string } | null | undefined,
  telegramId: string,
): boolean {
  return record !== null && record !== undefined && record.userTelegramId === telegramId;
}
