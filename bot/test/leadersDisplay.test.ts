import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildLeadersPage,
  LEADERS_PAGE_SIZE,
  RANKED_CAP,
} from "../src/leadersDisplay.js";
import { loadSeedLeaders } from "../src/leaders.js";
import { InMemoryStore, type LeaderWithFollowers } from "../src/store.js";

const SEED_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "leaders.seed.json",
);
const VERIFIED_NOW = new Date("2026-12-27T13:00:00Z");

function entry(
  i: number,
  score: number | null,
  tier: 1 | 2 | null,
): LeaderWithFollowers {
  return {
    leader: {
      wallet: `Wallet${String(i).padStart(38, "1")}`,
      label: null,
      stats: {
        realizedPnlUsd30d: 10_000 - i,
        winRate: 0.7,
        closedTrades: 50,
        medianHoldMinutes: 120,
        maxDrawdownUsd: 500,
        largestWinUsd: 1_000,
        lastTradeAt: "2026-12-27T00:00:00Z",
      },
      score,
      tier,
      source: "seed:test",
      updatedAt: new Date(),
    },
    followerCount: i,
  };
}

function buttonData(page: ReturnType<typeof buildLeadersPage>): string[] {
  return page!.keyboard.inline_keyboard.flat().map((b) =>
    "callback_data" in b ? b.callback_data : "",
  );
}

test("leaders page: ranked cap 25, paginated, watchlist on last page", () => {
  const entries = [
    ...Array.from({ length: 30 }, (_, i) => entry(i, 90 - i, 1)),
    ...Array.from({ length: 3 }, (_, i) => entry(100 + i, null, 2)),
    entry(200, null, null), // manually followed, never shown here
  ];
  const first = buildLeadersPage(entries, new Set(), 0)!;
  assert.equal(first.rankedTotal, RANKED_CAP);
  assert.equal(first.rankedShown, LEADERS_PAGE_SIZE);
  assert.equal(first.pages, 3);
  assert.equal(first.watchlistShown, 0);
  assert.ok(first.text.includes("Showing 1–10 of 25 ranked"));
  assert.ok(first.text.includes(`top ${RANKED_CAP} of 30`));
  assert.ok(!first.text.includes("Watchlist"));
  assert.ok(buttonData(first).includes("leaders:page:1"));
  assert.ok(first.text.length <= 4096);

  const last = buildLeadersPage(entries, new Set(), 99)!; // clamps
  assert.equal(last.page, 2);
  assert.equal(last.rankedShown, 5);
  assert.equal(last.watchlistShown, 3);
  assert.ok(last.text.includes("Watchlist — higher risk, not fully verified"));
  assert.ok(last.text.includes("one check is unverified"));
  assert.ok(buttonData(last).includes("leaders:page:1"));
  // Follow buttons for the 5 ranked + 3 watchlist shown.
  assert.equal(
    buttonData(last).filter((d) => d.startsWith("follow:")).length,
    8,
  );
  assert.ok(last.text.length <= 4096);
});

test("leaders page: watchlist-only and empty states", () => {
  const only = buildLeadersPage([entry(1, null, 2)], new Set())!;
  assert.equal(only.rankedTotal, 0);
  assert.equal(only.watchlistShown, 1);
  assert.ok(only.text.includes("Watchlist"));
  assert.equal(buildLeadersPage([], new Set()), null);
  assert.equal(buildLeadersPage([entry(1, null, null)], new Set()), null);
});

test("leaders page: following state flips button to unfollow", () => {
  const e = entry(1, 80, 1);
  const page = buildLeadersPage(
    [e],
    new Set([e.leader.wallet]),
  )!;
  assert.ok(buttonData(page).includes(`unfollow:${e.leader.wallet}`));
});

test("shipped seed renders: 21 ranked over 3 pages + 3 watchlist", async () => {
  const store = new InMemoryStore();
  await store.init();
  const { loaded, ranked, watchlist } = await loadSeedLeaders(
    store,
    SEED_PATH,
    VERIFIED_NOW,
  );
  assert.equal(loaded, 24);
  assert.equal(ranked, 21);
  assert.equal(watchlist, 3);
  const entries = await store.listLeaders(50);
  const first = buildLeadersPage(entries, new Set(), 0)!;
  assert.equal(first.pages, 3);
  assert.ok(first.text.includes("Showing 1–10 of 21 ranked"));
  const last = buildLeadersPage(entries, new Set(), 2)!;
  assert.equal(last.rankedShown, 1);
  assert.equal(last.watchlistShown, 3);
  assert.ok(last.text.length <= 4096);
  // Every ranked wallet appears across pages exactly once.
  const seen = new Set<string>();
  for (let p = 0; p < first.pages; p++) {
    for (const d of buttonData(buildLeadersPage(entries, new Set(), p))) {
      if (d.startsWith("follow:")) seen.add(d.slice("follow:".length));
    }
  }
  assert.equal(seen.size, 24);
  await store.close();
});
