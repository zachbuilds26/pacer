import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateLeader,
  loadSeedLeaders,
  parseSeedLeaders,
} from "../src/leaders.js";
import { InMemoryStore } from "../src/store.js";

const SEED_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "leaders.seed.json",
);
// Verification date of the shipped seed. Gates are evaluated as of
// this moment so the test does not rot as the stats age — refreshing
// the seed means updating verifiedAt in the file AND this date.
const VERIFIED_NOW = new Date("2026-12-27T13:00:00Z");

test("shipped seed file: every entry sourced, dated, unknowns explicit", async () => {
  const seeds = parseSeedLeaders(await readFile(SEED_PATH, "utf8"));
  assert.ok(seeds.length >= 20, `expected 20+ seed leaders, got ${seeds.length}`);
  const wallets = new Set(seeds.map((s) => s.wallet));
  assert.equal(wallets.size, seeds.length, "duplicate wallets in seed");
  for (const seed of seeds) {
    assert.ok(seed.source, `${seed.wallet} missing source`);
    // The shipped seed carries no per-entry source URLs;
    // provenance is the generic source label + verifiedAt date.
    if (seed.sourceUrl) {
      assert.ok(seed.sourceUrl.startsWith("https://"));
    }
    assert.equal(seed.verifiedAt, "2026-12-27");
    assert.ok(seed.stats, `${seed.wallet} missing stats`);
    assert.ok(
      Array.isArray(seed.unknowns),
      `${seed.wallet} must list unverified fields explicitly`,
    );
    // An absent optional stat must be declared unknown, never silent.
    for (const field of [
      "profitFactor",
      "maxDrawdownUsd",
      "largestWinUsd",
      "profitableWeeks",
    ] as const) {
      if (seed.stats[field] === undefined) {
        assert.ok(
          seed.unknowns.includes(field),
          `${seed.wallet}: ${field} absent but not declared unknown`,
        );
      }
    }
  }
});

test("shipped seed: ranked entries pass every gate at verification time", async () => {
  const seeds = parseSeedLeaders(await readFile(SEED_PATH, "utf8"));
  let ranked = 0;
  for (const seed of seeds) {
    const result = evaluateLeader(seed.stats!, VERIFIED_NOW);
    if (result.eligible) {
      ranked++;
      // Ranked means the one-lucky-trade check was actually verified.
      assert.notEqual(seed.stats!.largestWinUsd, undefined);
      assert.ok(
        seed.stats!.largestWinUsd! <= 0.6 * seed.stats!.realizedPnlUsd30d,
      );
    } else {
      // Unranked seed entries are Tier-2 watchlist only, and their
      // notes must say so plainly (research writes "TIER 2 WATCHLIST
      // (unranked, higher risk): ..." — case is not the invariant,
      // the explicit higher-risk label is).
      assert.equal(
        seed.tier,
        2,
        `${seed.wallet} unranked (${result.reasons.join("; ")}) but tier is not 2`,
      );
      assert.ok(
        /watchlist/i.test(seed.notes ?? "") &&
          /unranked/i.test(seed.notes ?? ""),
        `${seed.wallet} unranked but notes don't label it watchlist/unranked`,
      );
    }
    // Tier 2 is never ranked, even if stats later pass the gates:
    // promotion requires the missing check verified in the seed.
    if (seed.tier === 2) {
      assert.ok(
        seed.unknowns!.includes("largestWinUsd"),
        `${seed.wallet} tier 2 but largestWinUsd not declared unknown`,
      );
    }
  }
  assert.ok(ranked >= 20, `expected at least 20 ranked leaders, got ${ranked}`);
});

test("seed loads into store ranked-first for /leaders", async () => {
  const store = new InMemoryStore();
  await store.init();
  const { loaded, ranked, watchlist } = await loadSeedLeaders(
    store,
    SEED_PATH,
    VERIFIED_NOW,
  );
  assert.ok(loaded >= 20);
  assert.ok(ranked >= 20, `expected 20+ ranked, got ${ranked}`);
  assert.ok(watchlist >= 1, `expected watchlist entries, got ${watchlist}`);
  assert.equal(loaded, ranked + watchlist);
  const entries = await store.listLeaders(50);
  // Watchlist entries carry tier 2 and no score; ranked carry tier 1.
  for (const e of entries) {
    if (e.leader.score !== null) assert.equal(e.leader.tier, 1);
    else assert.equal(e.leader.tier, 2);
  }
  const scores = entries.map((e) => e.leader.score);
  const firstUnranked = scores.findIndex((s) => s === null);
  assert.ok(
    scores.slice(0, ranked).every((s) => s !== null),
    "ranked leaders must come first",
  );
  if (firstUnranked !== -1) {
    assert.ok(scores.slice(firstUnranked).every((s) => s === null));
  }
  // Scores descending.
  const rankedScores = scores.filter((s): s is number => s !== null);
  assert.deepEqual(rankedScores, [...rankedScores].sort((a, b) => b - a));
  await store.close();
});
