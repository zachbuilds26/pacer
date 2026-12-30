import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BirdeyeProvider,
  SolanaTrackerProvider,
  evaluateLeader,
  isValidSolanaAddress,
  parseSeedLeaders,
  rankLeaders,
  scoreLeader,
} from "../src/leaders.js";
import type { LeaderStats } from "../src/store.js";

const NOW = new Date("2026-12-27T12:00:00Z");

function goodStats(overrides: Partial<LeaderStats> = {}): LeaderStats {
  return {
    realizedPnlUsd30d: 18_400,
    winRate: 0.41,
    closedTrades: 64,
    profitFactor: 1.9,
    maxDrawdownUsd: 3_200,
    medianHoldMinutes: 47,
    largestWinUsd: 4_100,
    lastTradeAt: "2026-12-26T10:00:00Z",
    profitableWeeks: 3,
    copyability: 0.8,
    ...overrides,
  };
}

test("a solid track record passes all gates", () => {
  const result = evaluateLeader(goodStats(), NOW);
  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, []);
});

test("each gate rejects on its own", () => {
  const cases: Array<Partial<LeaderStats>> = [
    { closedTrades: 19 },
    { realizedPnlUsd30d: 0 },
    { realizedPnlUsd30d: -500 },
    { lastTradeAt: "2026-12-10T10:00:00Z" }, // >7 days before NOW
    { medianHoldMinutes: 1 },
    { largestWinUsd: 18_400 * 0.61 }, // one lucky coin
  ];
  for (const overrides of cases) {
    const result = evaluateLeader(goodStats(overrides), NOW);
    assert.equal(result.eligible, false, JSON.stringify(overrides));
    assert.ok(result.reasons.length >= 1);
  }
});

test("score is 0-100 and better stats score higher", () => {
  const strong = scoreLeader(goodStats());
  const weak = scoreLeader(
    goodStats({
      realizedPnlUsd30d: 900,
      winRate: 0.3,
      profitFactor: 1.1,
      maxDrawdownUsd: 800,
      profitableWeeks: 1,
      copyability: 0.3,
    }),
  );
  assert.ok(strong > weak, `${strong} should beat ${weak}`);
  assert.ok(strong <= 100 && weak >= 0);
});

test("rankLeaders drops gate failures and sorts by score", () => {
  const ranked = rankLeaders(
    [
      { wallet: "weak-but-eligible", stats: goodStats({ realizedPnlUsd30d: 2_000, largestWinUsd: 500 }) },
      { wallet: "strong", stats: goodStats() },
      { wallet: "sniper", stats: goodStats({ medianHoldMinutes: 0.5 }) },
      { wallet: "inactive", stats: goodStats({ lastTradeAt: "2026-11-01T00:00:00Z" }) },
    ],
    NOW,
  );
  assert.deepEqual(
    ranked.map((r) => r.wallet),
    ["strong", "weak-but-eligible"],
  );
});

test("address validation accepts real addresses, rejects junk", () => {
  assert.equal(
    isValidSolanaAddress("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    true,
  );
  assert.equal(isValidSolanaAddress("not-an-address"), false);
  assert.equal(isValidSolanaAddress(""), false);
  assert.equal(isValidSolanaAddress("7xKz"), false);
});

test("seed file parsing: empty example ok, bad wallet rejected", () => {
  assert.deepEqual(parseSeedLeaders('{"leaders": []}'), []);
  assert.deepEqual(parseSeedLeaders("[]"), []);
  assert.throws(() =>
    parseSeedLeaders('{"leaders": [{"wallet": "nope"}]}'),
  );
  assert.throws(() => parseSeedLeaders('{"nope": true}'));
});

test("provider stubs fail plainly without keys, never invent stats", async () => {
  await assert.rejects(
    () => new SolanaTrackerProvider(undefined).fetchLeaderStats("x"),
    /SOLANA_TRACKER_API_KEY is not set/,
  );
  await assert.rejects(
    () => new BirdeyeProvider(undefined).fetchLeaderStats("x"),
    /BIRDEYE_API_KEY is not set/,
  );
  await assert.rejects(
    () => new SolanaTrackerProvider("key").fetchLeaderStats("x"),
    /not wired up yet/,
  );
});

test("unknown largest win is NOT ranked (no fake gate pass)", () => {
  const stats = goodStats();
  delete stats.largestWinUsd;
  const result = evaluateLeader(stats, NOW);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.some((r) => r.includes("largest single win is unknown")));
});

test("unknown score inputs score neutral, never crash or invent", () => {
  const stats = goodStats();
  delete stats.profitFactor;
  delete stats.maxDrawdownUsd;
  delete stats.profitableWeeks;
  const score = scoreLeader(stats);
  assert.ok(score > 0 && score <= 100);
  // Neutral (half) beats terrible known values, loses to great ones.
  const terrible = scoreLeader(
    goodStats({ profitFactor: 0.5, maxDrawdownUsd: 18_400, profitableWeeks: 0 }),
  );
  const great = scoreLeader(
    goodStats({ profitFactor: 3, maxDrawdownUsd: 0, profitableWeeks: 4 }),
  );
  assert.ok(score > terrible && score < great);
});

test("seed metadata (source/verifiedAt/unknowns) survives parsing", () => {
  const seeds = parseSeedLeaders(
    JSON.stringify({
      leaders: [
        {
          wallet: "DyXg3Xp6BoMq5K6Nmdb7hEzPMpkRWH2aXHHZhUgN1gd6",
          label: "DyXg…1gd6",
          source: "public wallet analytics",
          sourceUrl: "https://example.com/wallet-analytics",
          verifiedAt: "2026-12-27",
          unknowns: ["profitFactor", "maxDrawdownUsd"],
          stats: {
            realizedPnlUsd30d: 1000,
            winRate: 0.5,
            closedTrades: 30,
            medianHoldMinutes: 60,
            largestWinUsd: 200,
            lastTradeAt: "2026-12-26T00:00:00Z",
          },
        },
      ],
    }),
  );
  assert.equal(seeds.length, 1);
  assert.equal(seeds[0]?.source, "public wallet analytics");
  assert.equal(seeds[0]?.verifiedAt, "2026-12-27");
  assert.deepEqual(seeds[0]?.unknowns, ["profitFactor", "maxDrawdownUsd"]);
  assert.equal(seeds[0]?.stats?.profitFactor, undefined);
});

test("seed stats with malformed optional fields are rejected", () => {
  assert.throws(() =>
    parseSeedLeaders(
      JSON.stringify({
        leaders: [
          {
            wallet: "DyXg3Xp6BoMq5K6Nmdb7hEzPMpkRWH2aXHHZhUgN1gd6",
            stats: {
              realizedPnlUsd30d: 1000,
              winRate: 0.5,
              closedTrades: 30,
              medianHoldMinutes: 60,
              lastTradeAt: "2026-12-26T00:00:00Z",
              profitFactor: "lots",
            },
          },
        ],
      }),
    ),
  );
});
