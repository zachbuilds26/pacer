/**
 * Shared display helpers — ONE style system for every Pacer message.
 *
 * Style (top trading bots class, kept moderate):
 * - Telegram HTML parse_mode everywhere; ALL dynamic values escaped.
 * - Bold header with one emoji, then "Label: <b>value</b>" lines.
 * - <code> for tap-to-copy values (addresses, contract addresses, keys).
 * - <i>italics</i> for warnings/disclaimers.
 * - 🟢/🔴 for profit/loss and buy/sell, consistently.
 * - Numbers: $1,234.56 exact, $1.24M / $850k compact for mcap/liquidity,
 *   +42.0% signed percent.
 */

import { icon } from "./icons.js";

export function shortenAddress(address: string): string {
  if (address.length <= 10) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/** Escape a dynamic value for Telegram HTML. Token names are attacker-
 * controlled — never interpolate one without this. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Truncate an untrusted label (token symbol/name, leader label) so a
 * pathological value can't blow the 4096-char message limit. */
export function clampLabel(text: string, max = 32): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function finite(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

/**
 * Money, exact to cents: $0.50, $25, $1,234.56. Compact only at
 * $100k+ ($850k, $1.24M) where cents stop mattering — mcap/liquidity.
 */
export function formatUsd(n: number): string {
  const value = finite(n);
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${sign}$${trimZeros((abs / 1_000_000).toFixed(2))}M`;
  if (abs >= 100_000) return `${sign}$${trimZeros((abs / 1_000).toFixed(1))}k`;
  return (
    sign +
    "$" +
    abs.toLocaleString("en-US", {
      minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
      maximumFractionDigits: 2,
    })
  );
}

function trimZeros(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/** +$12.50 / -$3.25 / $0 — always signed except zero. */
export function formatSignedUsd(n: number): string {
  const value = finite(n);
  if (Math.abs(value) < 0.005) return "$0";
  return (value > 0 ? "+" : "") + formatUsd(value);
}

/** +42.0% / -30.0% / 0.0% */
export function formatSignedPct(n: number): string {
  const value = finite(n);
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}${Math.abs(value).toFixed(1)}%`;
}

/** "45m" / "2.5h" / "3d" — median hold display. */
export function formatHold(minutes: number): string {
  const m = finite(minutes);
  if (m < 90) return `${Math.round(m)}m`;
  if (m < 60 * 36) return `${trimZeros((m / 60).toFixed(1))}h`;
  return `${trimZeros((m / 1440).toFixed(1))}d`;
}

/** 🟢 for gains, 🔴 for losses, ⚪ flat. */
export function pnlEmoji(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 0.005) return "⚪";
  return icon(n > 0 ? "up" : "down");
}

/** "$TOKEN" label from an untrusted symbol, escaped + clamped. */
export function tokenLabel(
  symbol: string | null | undefined,
  mint: string,
): string {
  if (symbol && clampLabel(symbol)) {
    return `$${escapeHtml(clampLabel(symbol))}`;
  }
  return `<code>${escapeHtml(shortenAddress(mint))}</code>`;
}

/** Bold header line: "🏃 <b>Leaders</b>" */
export function header(emoji: string, title: string): string {
  return `${emoji} <b>${escapeHtml(title)}</b>`;
}

/** "Label: <b>value</b>" — value must already be escaped/formatted. */
export function line(label: string, valueHtml: string): string {
  return `${escapeHtml(label)}: <b>${valueHtml}</b>`;
}

/** Tap-to-copy code span for an address/hash/key. */
export function code(value: string): string {
  return `<code>${escapeHtml(value)}</code>`;
}

/** Italic warning/disclaimer. Text is escaped. */
export function note(text: string): string {
  return `<i>${escapeHtml(text)}</i>`;
}

export const TELEGRAM_MAX_CHARS = 4096;

/**
 * Hard cap a message under Telegram's limit. Cuts on a line boundary
 * where possible and appends a plain truncation note. Callers should
 * paginate/cap lists first; this is the never-throw backstop.
 */
export function clampMessage(text: string, max = 4000): string {
  if (text.length <= max) return text;
  const suffix = "\n<i>…and more — open the menu to see the rest.</i>";
  let budget = Math.max(0, max - suffix.length);
  let cut = text.slice(0, budget);
  // Prefer a line boundary (unless that would throw away most of it).
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > budget / 2) cut = cut.slice(0, lastNewline);
  // Never split a surrogate pair or an HTML entity.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  cut = cut.replace(/&[#A-Za-z0-9]*$/, "");
  // Never leave a dangling partial tag from the cut point.
  cut = cut.replace(/<[^>]*$/, "");
  // Balance tags: close everything still open, innermost first.
  // (Telegram HTML subset: b/i/u/s/code/pre/a; attributes on <a>.)
  const open: string[] = [];
  for (const m of cut.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)(?:\s[^>]*)?>/g)) {
    const tag = m[1]!.toLowerCase();
    if (m[0].startsWith("</")) {
      const i = open.lastIndexOf(tag);
      if (i >= 0) open.splice(i, 1);
    } else if (!m[0].endsWith("/>")) {
      open.push(tag);
    }
  }
  let closing = open.reverse().map((t) => `</${t}>`).join("");
  // Closing tags must fit too: shrink the cut until they do.
  while (cut.length + closing.length + suffix.length > max && cut.length > 0) {
    cut = cut.slice(0, Math.max(0, cut.length - 64));
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    cut = cut.replace(/&[#A-Za-z0-9]*$/, "").replace(/<[^>]*$/, "");
    const still: string[] = [];
    for (const m of cut.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)(?:\s[^>]*)?>/g)) {
      const tag = m[1]!.toLowerCase();
      if (m[0].startsWith("</")) { const i = still.lastIndexOf(tag); if (i >= 0) still.splice(i, 1); }
      else if (!m[0].endsWith("/>")) still.push(tag);
    }
    closing = still.reverse().map((t) => `</${t}>`).join("");
  }
  return cut + closing + suffix;
}

/** Standard send options: HTML, no link-preview clutter. */
export const HTML_NO_PREVIEW = {
  parse_mode: "HTML" as const,
  link_preview_options: { is_disabled: true },
};
