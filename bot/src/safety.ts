/**
 * Token safety signals for the paste-CA card — pure function.
 *
 * Built ONLY from data Pacer actually has: DexScreener liquidity,
 * market cap, pool age, 24h price move and 24h volume (the Vibed
 * token endpoint returns price/mcap only — no holder data, so holder
 * concentration is NOT checked and never implied). Missing data is
 * reported as "unknown" and can never produce a green result.
 * Green means "fewer red flags in these checks", never "safe".
 */
import { formatSignedPct, formatUsd } from "./format.js";

/** Below this liquidity a token is hard to sell. */
export const THIN_LIQUIDITY_USD = 15_000;

export interface SafetyInput {
  liquidityUsd: number | null;
  marketCapUsd: number | null;
  priceChange24hPct: number | null;
  pairCreatedAtMs: number | null;
  volume24hUsd: number | null;
  /** Injectable clock for tests. */
  nowMs?: number;
}

export type SafetyCheckLevel = "good" | "warn" | "bad" | "unknown";

export interface SafetyCheck {
  level: SafetyCheckLevel;
  text: string;
}

export interface SafetyScore {
  level: "green" | "yellow" | "red";
  emoji: "🟢" | "🟡" | "🔴";
  label: string;
  checks: SafetyCheck[];
}

const CHECK_EMOJI: Record<SafetyCheckLevel, string> = {
  good: "✅",
  warn: "⚠️",
  bad: "🔴",
  unknown: "❓",
};

export function formatPoolAge(ageMs: number): string {
  const minutes = ageMs / 60_000;
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))}m old`;
  const hours = minutes / 60;
  if (hours < 48) return `${Math.round(hours)}h old`;
  return `${Math.round(hours / 24)}d old`;
}

export function scoreTokenSafety(input: SafetyInput): SafetyScore {
  const now = input.nowMs ?? Date.now();
  const checks: SafetyCheck[] = [];

  // Liquidity: can you actually sell?
  if (input.liquidityUsd === null) {
    checks.push({
      level: "unknown",
      text: "Liquidity unknown — this token may be hard to sell",
    });
  } else if (input.liquidityUsd < THIN_LIQUIDITY_USD) {
    checks.push({
      level: "bad",
      text: `Thin liquidity (${formatUsd(input.liquidityUsd)}) — hard to sell, price can crash on exit`,
    });
  } else if (input.liquidityUsd < 50_000) {
    checks.push({
      level: "warn",
      text: `Modest liquidity (${formatUsd(input.liquidityUsd)}) — bigger sells move the price`,
    });
  } else {
    checks.push({
      level: "good",
      text: `Liquidity ${formatUsd(input.liquidityUsd)}`,
    });
  }

  // Liquidity vs market cap: exit depth relative to valuation.
  if (input.liquidityUsd === null || input.marketCapUsd === null) {
    checks.push({
      level: "unknown",
      text: "Liquidity vs market cap unknown",
    });
  } else {
    const pct = (input.liquidityUsd / input.marketCapUsd) * 100;
    if (pct < 2) {
      checks.push({
        level: "bad",
        text: `Liquidity is only ${pct.toFixed(1)}% of market cap — very little exit depth`,
      });
    } else if (pct < 5) {
      checks.push({
        level: "warn",
        text: `Liquidity is ${pct.toFixed(1)}% of market cap — shallow exit depth`,
      });
    } else {
      checks.push({
        level: "good",
        text: `Liquidity is ${pct.toFixed(1)}% of market cap`,
      });
    }
  }

  // Pool age: brand-new pools are where rugs live.
  if (input.pairCreatedAtMs === null || input.pairCreatedAtMs > now) {
    checks.push({ level: "unknown", text: "Pool age unknown" });
  } else {
    const ageMs = now - input.pairCreatedAtMs;
    const age = formatPoolAge(ageMs);
    if (ageMs < 60 * 60 * 1000) {
      checks.push({
        level: "bad",
        text: `Pool is ${age} — brand new, highest rug risk`,
      });
    } else if (ageMs < 24 * 60 * 60 * 1000) {
      checks.push({
        level: "warn",
        text: `Pool is ${age} — very new`,
      });
    } else {
      checks.push({ level: "good", text: `Pool is ${age}` });
    }
  }

  // 24h move: crashing or wildly volatile.
  if (input.priceChange24hPct === null) {
    checks.push({ level: "unknown", text: "24h price move unknown" });
  } else if (input.priceChange24hPct <= -50) {
    checks.push({
      level: "bad",
      text: `Down ${formatSignedPct(input.priceChange24hPct)} in 24h — crashing`,
    });
  } else if (Math.abs(input.priceChange24hPct) >= 50) {
    checks.push({
      level: "warn",
      text: `${formatSignedPct(input.priceChange24hPct)} in 24h — very volatile`,
    });
  } else {
    checks.push({
      level: "good",
      text: `${formatSignedPct(input.priceChange24hPct)} in 24h`,
    });
  }

  // 24h volume: is anyone actually trading it?
  if (input.volume24hUsd === null) {
    checks.push({ level: "unknown", text: "24h volume unknown" });
  } else if (input.volume24hUsd < 1_000) {
    checks.push({
      level: "warn",
      text: `Barely trading (${formatUsd(input.volume24hUsd)} volume in 24h)`,
    });
  } else {
    checks.push({
      level: "good",
      text: `${formatUsd(input.volume24hUsd)} traded in 24h`,
    });
  }

  const level = checks.some((c) => c.level === "bad")
    ? "red"
    : checks.some((c) => c.level !== "good")
      ? "yellow"
      : "green";
  return {
    level,
    emoji: level === "red" ? "🔴" : level === "yellow" ? "🟡" : "🟢",
    label:
      level === "red"
        ? "High-risk signals"
        : level === "yellow"
          ? "Mixed / unknown signals"
          : "Fewer red flags",
    checks,
  };
}

/** HTML block for the token card. Check texts are built from numbers
 * only (no untrusted strings), so no escaping is needed. */
export function renderSafetyScore(score: SafetyScore): string {
  const lines = [
    `🛡 <b>Safety check: ${score.emoji} ${score.label}</b>`,
    ...score.checks.map((c) => `${CHECK_EMOJI[c.level]} ${c.text}`),
    "<i>Liquidity/age/trading only — holders + mint controls unseen — not a guarantee.</i>",
  ];
  return lines.join("\n");
}
