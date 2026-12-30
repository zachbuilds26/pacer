/**
 * Leaderboard scoring (PROJECT_PLAN.md §5) — pure functions, no I/O.
 *
 * Gates first (a wallet must pass ALL to be ranked), then a 0–100 score.
 * The formula is published in-bot: rank by realized profit, consistency
 * and copyability, not by one lucky 100x. Stats come from a PnL provider
 * or a hand-verified seed file — this module never invents numbers.
 */
import { readFile } from "node:fs/promises";
import { PublicKey } from "@solana/web3.js";
import type { LeaderStats, LeaderTier, Store } from "./store.js";

export const GATES = {
  minClosedTrades: 20,
  maxDaysSinceLastTrade: 7,
  minMedianHoldMinutes: 2,
  maxSingleTradeShareOfProfit: 0.6,
} as const;

export interface GateResult {
  eligible: boolean;
  /** Plain-words reasons the wallet is NOT ranked (empty when eligible). */
  reasons: string[];
}

export function evaluateLeader(
  stats: LeaderStats,
  now: Date = new Date(),
): GateResult {
  const reasons: string[] = [];

  if (stats.closedTrades < GATES.minClosedTrades) {
    reasons.push(
      `only ${stats.closedTrades} closed trades (need ${GATES.minClosedTrades}+)`,
    );
  }
  if (!(stats.realizedPnlUsd30d > 0)) {
    reasons.push("realized profit is not positive");
  }
  const lastTradeMs = Date.parse(stats.lastTradeAt);
  if (!Number.isFinite(lastTradeMs)) {
    reasons.push("last trade time is unknown");
  } else if (lastTradeMs > now.getTime() + 60 * 60 * 1000) {
    reasons.push("last trade time is in the future");
  } else if (
    now.getTime() - lastTradeMs >
    GATES.maxDaysSinceLastTrade * 24 * 60 * 60 * 1000
  ) {
    reasons.push(`no trades in the last ${GATES.maxDaysSinceLastTrade} days`);
  }
  if (stats.medianHoldMinutes < GATES.minMedianHoldMinutes) {
    reasons.push(
      `median hold under ${GATES.minMedianHoldMinutes} minutes (too fast to copy)`,
    );
  }
  if (stats.largestWinUsd === undefined) {
    // Honesty rule: an unverified gate is not a passed gate.
    reasons.push(
      "largest single win is unknown (one-lucky-trade check not verified)",
    );
  } else if (
    stats.realizedPnlUsd30d > 0 &&
    stats.largestWinUsd >
      GATES.maxSingleTradeShareOfProfit * stats.realizedPnlUsd30d
  ) {
    reasons.push("most profit came from a single trade");
  }

  return { eligible: reasons.length === 0, reasons };
}

function clamp01(n: number): number {
  if (n === Number.POSITIVE_INFINITY) return 1; // e.g. profit factor, no losses
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/**
 * 0–100 score. Weights (published):
 * - 30 realized PnL, log-scaled ($100k+ maxes it out)
 * - 20 win rate (80%+ maxes it out)
 * - 20 profit factor (3.0+ maxes it out)
 * - 10 drawdown control (drawdown small vs profit scores high)
 * - 10 consistency (profitable weeks out of 4)
 * - 10 copyability (followers get a price close to the leader's;
 *   neutral 0.5 until we can measure it ourselves)
 */
export function scoreLeader(stats: LeaderStats): number {
  const pnlPart =
    clamp01(
      Math.log10(1 + Math.max(0, stats.realizedPnlUsd30d)) /
        Math.log10(1 + 100_000),
    ) * 30;
  const winRatePart = clamp01(stats.winRate / 0.8) * 20;
  // Unknown score inputs score neutral (half), never invented.
  const profitFactorPart =
    stats.profitFactor === undefined
      ? 10
      : clamp01(stats.profitFactor / 3) * 20;
  const drawdownPart =
    stats.maxDrawdownUsd === undefined
      ? 5
      : clamp01(
          1 - stats.maxDrawdownUsd / Math.max(1, stats.realizedPnlUsd30d),
        ) * 10;
  const consistencyPart =
    stats.profitableWeeks === undefined
      ? 5
      : clamp01(stats.profitableWeeks / 4) * 10;
  const copyabilityPart = clamp01(stats.copyability ?? 0.5) * 10;

  const total =
    pnlPart +
    winRatePart +
    profitFactorPart +
    drawdownPart +
    consistencyPart +
    copyabilityPart;
  return Math.round(total * 10) / 10;
}

export interface RankedLeader {
  wallet: string;
  stats: LeaderStats;
  score: number;
}

/** Filter to gate-passers and sort best first. */
export function rankLeaders(
  candidates: Array<{ wallet: string; stats: LeaderStats }>,
  now: Date = new Date(),
): RankedLeader[] {
  return candidates
    .filter((c) => evaluateLeader(c.stats, now).eligible)
    .map((c) => ({ wallet: c.wallet, stats: c.stats, score: scoreLeader(c.stats) }))
    .sort((a, b) => b.score - a.score);
}

export function isValidSolanaAddress(address: string): boolean {
  try {
    const key = new PublicKey(address);
    // Round-trip check rejects strings PublicKey tolerates but that are
    // not canonical base58 addresses.
    return key.toBase58() === address;
  } catch {
    return false;
  }
}

/* ------------------------- PnL data providers ------------------------ */

/**
 * Source of verified leader stats. Implementations land when Emmanuel
 * provides API keys; until then these stubs fail plainly instead of
 * returning made-up numbers.
 */
export interface LeaderStatsProvider {
  readonly name: string;
  fetchLeaderStats(wallet: string): Promise<LeaderStats>;
}

export class SolanaTrackerProvider implements LeaderStatsProvider {
  readonly name = "solana-tracker";
  constructor(private readonly apiKey: string | undefined) {}

  async fetchLeaderStats(_wallet: string): Promise<LeaderStats> {
    if (!this.apiKey) {
      throw new Error(
        "SOLANA_TRACKER_API_KEY is not set, so Pacer cannot fetch wallet " +
          "track records yet. Set it in Railway > Variables.",
      );
    }
    throw new Error(
      "Solana Tracker fetching is not wired up yet (next build step). " +
        "No stats were fetched.",
    );
  }
}

export class BirdeyeProvider implements LeaderStatsProvider {
  readonly name = "birdeye";
  constructor(private readonly apiKey: string | undefined) {}

  async fetchLeaderStats(_wallet: string): Promise<LeaderStats> {
    if (!this.apiKey) {
      throw new Error(
        "BIRDEYE_API_KEY is not set, so Pacer cannot fetch wallet track " +
          "records yet. Set it in Railway > Variables.",
      );
    }
    throw new Error(
      "Birdeye fetching is not wired up yet (next build step). " +
        "No stats were fetched.",
    );
  }
}

/* ---------------------------- Seed file ------------------------------ */

export interface SeedLeader {
  wallet: string;
  label?: string;
  /**
   * 1 = ranked (every gate verified), 2 = watchlist (profitable and
   * active but one check unverified — higher risk, never ranked).
   * Optional for backward compat: when absent, a "TIER 2 WATCHLIST"
   * note implies 2, and gate-passers load as 1.
   */
  tier?: LeaderTier;
  stats?: LeaderStats;
  /** Where the stats came from, e.g. "public wallet analytics + RPC check". */
  source?: string;
  /** Checkable URL for the source above. */
  sourceUrl?: string;
  /** ISO date the stats were verified. Stats go stale — see docs/LEADERS.md. */
  verifiedAt?: string;
  /** Stat fields that could NOT be verified, named explicitly. */
  unknowns?: string[];
  notes?: string;
}

export function parseSeedLeaders(jsonText: string): SeedLeader[] {
  const parsed: unknown = JSON.parse(jsonText);
  const list: unknown = Array.isArray(parsed)
    ? parsed
    : (parsed as { leaders?: unknown })?.leaders;
  if (!Array.isArray(list)) {
    throw new Error(
      'Leaders file must be a JSON array or an object with a "leaders" array.',
    );
  }
  const seeds: SeedLeader[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const e = entry as Partial<SeedLeader>;
    if (typeof e?.wallet !== "string" || !isValidSolanaAddress(e.wallet)) {
      throw new Error(
        "Leaders file contains an entry without a valid Solana wallet address.",
      );
    }
    if (seen.has(e.wallet)) continue;
    seen.add(e.wallet);
    const str = (v: unknown, max: number): string | undefined =>
      typeof v === "string" && v.trim() ? v.slice(0, max) : undefined;
    if (e.tier !== undefined && e.tier !== 1 && e.tier !== 2) {
      throw new Error(
        "Leaders file contains an entry with an invalid tier (must be 1 or 2).",
      );
    }
    const notes = str(e.notes, 500);
    const tier: LeaderTier | undefined =
      e.tier ??
      (notes && /tier\s*2\s*watchlist/i.test(notes) ? 2 : undefined);
    seeds.push({
      wallet: e.wallet,
      label: str(e.label, 64),
      tier,
      stats: e.stats === undefined ? undefined : validateStats(e.stats),
      source: str(e.source, 200),
      sourceUrl: str(e.sourceUrl, 500),
      verifiedAt: str(e.verifiedAt, 40),
      unknowns: Array.isArray(e.unknowns)
        ? e.unknowns
            .filter((u): u is string => typeof u === "string")
            .slice(0, 20)
            .map((u) => u.slice(0, 120))
        : undefined,
      notes,
    });
  }
  return seeds;
}

/**
 * Load hand-curated seed leaders into the store. Score is computed only
 * when stats exist AND pass the gates AND the entry is not Tier 2
 * watchlist (watchlist wallets are never ranked until promoted in the
 * seed with the missing check verified). Returns loaded / ranked /
 * watchlist counts.
 */
export async function loadSeedLeaders(
  store: Store,
  filePath: string,
  now: Date = new Date(),
): Promise<{ loaded: number; ranked: number; watchlist: number }> {
  const text = await readFile(filePath, "utf8");
  const seeds = parseSeedLeaders(text);
  let ranked = 0;
  let watchlist = 0;
  for (const seed of seeds) {
    const score =
      seed.tier !== 2 &&
      seed.stats &&
      evaluateLeader(seed.stats, now).eligible
        ? scoreLeader(seed.stats)
        : null;
    if (score !== null) ranked++;
    if (seed.tier === 2) watchlist++;
    await store.upsertLeader({
      wallet: seed.wallet,
      label: seed.label ?? null,
      stats: seed.stats ?? null,
      score,
      tier: seed.tier ?? (score !== null ? 1 : null),
      source: seed.source ? `seed:${seed.source}`.slice(0, 200) : "seed",
    });
  }
  return { loaded: seeds.length, ranked, watchlist };
}

/** Reject malformed seed stats instead of ranking on garbage numbers. */
export function validateStats(raw: unknown): LeaderStats {
  const st = raw as Partial<LeaderStats> | null;
  const num = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v);
  if (
    !st ||
    typeof st !== "object" ||
    !num(st.realizedPnlUsd30d) ||
    !num(st.winRate) ||
    st.winRate < 0 ||
    st.winRate > 1 ||
    !num(st.closedTrades) ||
    !Number.isInteger(st.closedTrades) ||
    st.closedTrades < 0 ||
    // Optional fields: absent = unknown (allowed, handled honestly
    // downstream); present-but-malformed = rejected.
    (st.profitFactor !== undefined &&
      (!num(st.profitFactor) || st.profitFactor < 0)) ||
    (st.maxDrawdownUsd !== undefined &&
      (!num(st.maxDrawdownUsd) || st.maxDrawdownUsd < 0)) ||
    !num(st.medianHoldMinutes) ||
    st.medianHoldMinutes < 0 ||
    (st.largestWinUsd !== undefined &&
      (!num(st.largestWinUsd) || st.largestWinUsd < 0)) ||
    typeof st.lastTradeAt !== "string" ||
    !Number.isFinite(Date.parse(st.lastTradeAt)) ||
    (st.profitableWeeks !== undefined &&
      (!num(st.profitableWeeks) ||
        !Number.isInteger(st.profitableWeeks) ||
        st.profitableWeeks < 0 ||
        st.profitableWeeks > 4)) ||
    (st.copyability !== undefined &&
      (!num(st.copyability) || st.copyability < 0 || st.copyability > 1)) ||
    (st.avgHoldMinutes !== undefined &&
      (!num(st.avgHoldMinutes) || st.avgHoldMinutes < 0))
  ) {
    throw new Error(
      "Leaders file contains invalid stats (check winRate 0..1, " +
        "closedTrades, hold minutes, lastTradeAt; optional " +
        "profitFactor/drawdown/largestWinUsd/profitableWeeks must be " +
        "valid numbers when present).",
    );
  }
  // Strip anything that is not a known stat field.
  const clean: LeaderStats = {
    realizedPnlUsd30d: st.realizedPnlUsd30d as number,
    winRate: st.winRate as number,
    closedTrades: st.closedTrades as number,
    medianHoldMinutes: st.medianHoldMinutes as number,
    lastTradeAt: st.lastTradeAt,
  };
  if (st.profitFactor !== undefined) clean.profitFactor = st.profitFactor;
  if (st.maxDrawdownUsd !== undefined)
    clean.maxDrawdownUsd = st.maxDrawdownUsd;
  if (st.largestWinUsd !== undefined) clean.largestWinUsd = st.largestWinUsd;
  if (st.profitableWeeks !== undefined)
    clean.profitableWeeks = st.profitableWeeks;
  if (st.copyability !== undefined) clean.copyability = st.copyability;
  if (st.avgHoldMinutes !== undefined) clean.avgHoldMinutes = st.avgHoldMinutes;
  return clean;
}
