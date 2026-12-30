import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { BOT_COMMANDS, createBot, mainMenu } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { parseDexScreenerResponse } from "../src/dexscreener.js";
import { buildLeadersPage } from "../src/leadersDisplay.js";
import {
  computeCopySimulation,
  leaderDetailKeyboard,
  renderLeaderDetail,
} from "../src/leaderDetail.js";
import { renderPacerLeaderboard } from "../src/pacerLeaderboard.js";
import { renderSafetyScore, scoreTokenSafety } from "../src/safety.js";
import {
  InMemoryStore,
  parseUserSettings,
  type LeaderTradeRecord,
} from "../src/store.js";

const LEADER = "7xKzTG4xJ5QhBqJ8vN2mP3rS6tU9wXyZ1aB2cD3eF4gH";
const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const MINT2 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NOW = Date.parse("2026-12-27T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

/* ------------------------------ Safety ------------------------------ */

test("safety: all-good known data is green but never says safe", () => {
  const score = scoreTokenSafety({
    liquidityUsd: 850_000,
    marketCapUsd: 1_240_000,
    priceChange24hPct: 12.3,
    pairCreatedAtMs: NOW - 30 * DAY,
    volume24hUsd: 500_000,
    nowMs: NOW,
  });
  assert.equal(score.level, "green");
  const html = renderSafetyScore(score);
  assert.match(html, /Safety check: 🟢 Fewer red flags/);
  assert.match(html, /not a guarantee/);
  assert.doesNotMatch(html, /\bsafe\b/i);
});

test("safety: unknown data can never be green", () => {
  const score = scoreTokenSafety({
    liquidityUsd: null,
    marketCapUsd: null,
    priceChange24hPct: null,
    pairCreatedAtMs: null,
    volume24hUsd: null,
    nowMs: NOW,
  });
  assert.equal(score.level, "yellow");
  assert.ok(score.checks.every((c) => c.level === "unknown"));
  assert.match(renderSafetyScore(score), /Liquidity unknown/);
  assert.match(renderSafetyScore(score), /Pool age unknown/);
});

test("safety: thin liquidity / brand-new pool / crash are red", () => {
  const thin = scoreTokenSafety({
    liquidityUsd: 5_000,
    marketCapUsd: 100_000,
    priceChange24hPct: 0,
    pairCreatedAtMs: NOW - 30 * DAY,
    volume24hUsd: 50_000,
    nowMs: NOW,
  });
  assert.equal(thin.level, "red");
  assert.match(renderSafetyScore(thin), /Thin liquidity/);

  const fresh = scoreTokenSafety({
    liquidityUsd: 500_000,
    marketCapUsd: 1_000_000,
    priceChange24hPct: 0,
    pairCreatedAtMs: NOW - 10 * 60 * 1000,
    volume24hUsd: 50_000,
    nowMs: NOW,
  });
  assert.equal(fresh.level, "red");
  assert.match(renderSafetyScore(fresh), /brand new/);

  const crashing = scoreTokenSafety({
    liquidityUsd: 500_000,
    marketCapUsd: 1_000_000,
    priceChange24hPct: -80,
    pairCreatedAtMs: NOW - 30 * DAY,
    volume24hUsd: 50_000,
    nowMs: NOW,
  });
  assert.equal(crashing.level, "red");
});

test("dexscreener parser: pair age + volume, guarded when absent", () => {
  const info = parseDexScreenerResponse(
    {
      pairs: [
        {
          chainId: "solana",
          baseToken: { address: MINT, symbol: "TEST" },
          priceUsd: "0.001",
          liquidity: { usd: 62_000 },
          marketCap: 108_000,
          pairCreatedAt: NOW - DAY,
          volume: { h24: 12_345 },
        },
      ],
    },
    MINT,
  )!;
  assert.equal(info.pairCreatedAtMs, NOW - DAY);
  assert.equal(info.volume24hUsd, 12_345);

  const bare = parseDexScreenerResponse(
    {
      pairs: [
        {
          chainId: "solana",
          baseToken: { address: MINT },
          liquidity: { usd: 62_000 },
          pairCreatedAt: "junk",
          volume: { h24: -5 },
        },
      ],
    },
    MINT,
  )!;
  assert.equal(bare.pairCreatedAtMs, null);
  assert.equal(bare.volume24hUsd, null);
});

/* ------------------------- Leader receipts -------------------------- */

function leaderTrade(
  overrides: Partial<LeaderTradeRecord>,
): LeaderTradeRecord {
  return {
    id: "1",
    leaderWallet: LEADER,
    mint: MINT,
    side: "buy",
    usd: 1_000,
    mcapUsd: null,
    txSignature: "sig",
    occurredAt: new Date(NOW),
    ...overrides,
  };
}

test("copy simulation: only complete stored buy→sell pairs count", () => {
  const sim = computeCopySimulation([
    leaderTrade({ id: "1", side: "buy", usd: 1_000, occurredAt: new Date(NOW) }),
    leaderTrade({ id: "2", side: "sell", usd: 1_500, occurredAt: new Date(NOW + DAY) }),
    // Open position: buy only, never counted.
    leaderTrade({ id: "3", mint: MINT2, side: "buy", usd: 500, occurredAt: new Date(NOW) }),
  ])!;
  assert.equal(sim.mints, 1);
  assert.equal(sim.buyUsd, 1_000);
  assert.equal(sim.sellUsd, 1_500);
  assert.equal(sim.netUsd, 500);
  assert.equal(sim.netPer100Usd, 50);
  assert.equal(sim.uncountedTrades, 1);
});

test("copy simulation: unavailable when nothing honestly pairable", () => {
  assert.equal(computeCopySimulation([]), null);
  // Sell first = buy happened before Pacer watched: excluded.
  assert.equal(
    computeCopySimulation([
      leaderTrade({ side: "sell", usd: 900, occurredAt: new Date(NOW) }),
      leaderTrade({ id: "2", side: "buy", usd: 500, occurredAt: new Date(NOW + DAY) }),
    ]),
    null,
  );
  // USD unknown on any leg: excluded, never guessed.
  assert.equal(
    computeCopySimulation([
      leaderTrade({ side: "buy", usd: null, occurredAt: new Date(NOW) }),
      leaderTrade({ id: "2", side: "sell", usd: 900, occurredAt: new Date(NOW + DAY) }),
    ]),
    null,
  );
});

test("leader detail renders stats, trades, simulation, back button", async () => {
  const store = new InMemoryStore();
  await store.upsertUser("42", "emmanuel", "Emmanuel");
  const leader = await store.upsertLeader({
    wallet: LEADER,
    label: "Pace <b>Setter</b>",
    stats: {
      realizedPnlUsd30d: 12_000,
      winRate: 0.7,
      closedTrades: 50,
      medianHoldMinutes: 120,
      maxDrawdownUsd: 500,
      largestWinUsd: 2_000,
      lastTradeAt: "2026-12-26T00:00:00Z",
    },
    score: 88.5,
    tier: 1,
    source: "seed:test",
  });
  await store.recordLeaderTrade({
    leaderWallet: LEADER, mint: MINT, side: "buy", usd: 1_000,
    txSignature: "sig1", occurredAt: new Date(NOW),
  });
  await store.recordLeaderTrade({
    leaderWallet: LEADER, mint: MINT, side: "sell", usd: 800,
    txSignature: "sig2", occurredAt: new Date(NOW + DAY),
  });
  const trades = await store.listLeaderTrades(LEADER);
  assert.equal(trades.length, 2);
  assert.equal(trades[0]!.side, "sell"); // newest first

  const data = { leader, followerCount: 3, following: false, trades, page: 1 };
  const text = renderLeaderDetail(data);
  assert.match(text, /Leader receipts/);
  assert.match(text, /Pace &lt;b&gt;Setter&lt;\/b&gt;/); // label escaped
  assert.match(text, /Verified 30-day record/);
  assert.match(text, /\+\$12,000/);
  assert.match(text, /Copy simulation/);
  assert.match(text, /-\$200 \(-20\.0%\)/);
  assert.match(text, /rough estimate/i);
  assert.ok(text.length <= 4096);

  const cbs = leaderDetailKeyboard(data).inline_keyboard
    .flat()
    .map((b) => ("callback_data" in b ? b.callback_data : ""));
  assert.ok(cbs.includes(`follow:${LEADER}`));
  assert.ok(cbs.includes("leaders:page:1"));
  assert.ok(cbs.includes("menu:home"));
  assert.ok(cbs.includes("nav:close"));
});

test("leader detail: no stored trades = simulation unavailable, honest", () => {
  const text = renderLeaderDetail({
    leader: {
      wallet: LEADER, label: null, stats: null, score: null,
      tier: null, source: "manual", updatedAt: new Date(),
    },
    followerCount: 0,
    following: true,
    trades: [],
    page: 0,
  });
  assert.match(text, /No verified track record/);
  assert.match(text, /None stored yet/);
  assert.match(text, /Unavailable/);
});

test("leaders page carries a receipts button per leader", () => {
  const page = buildLeadersPage(
    [
      {
        leader: {
          wallet: LEADER, label: null, score: 90, tier: 1,
          source: "seed:test", updatedAt: new Date(),
          stats: {
            realizedPnlUsd30d: 1_000, winRate: 0.6, closedTrades: 30,
            medianHoldMinutes: 60, lastTradeAt: "2026-12-26T00:00:00Z",
          },
        },
        followerCount: 1,
      },
    ],
    new Set(),
    0,
  )!;
  const cbs = page.keyboard.inline_keyboard
    .flat()
    .map((b) => ("callback_data" in b ? b.callback_data : ""));
  assert.ok(cbs.includes(`leader:${LEADER}:0`));
  assert.ok(cbs.includes(`follow:${LEADER}`));
});

/* --------------------------- Top Pacers ----------------------------- */

test("settings: leaderboard name opt-in defaults off", () => {
  assert.equal(parseUserSettings({}).showNameOnLeaderboard, false);
  assert.equal(parseUserSettings(null).showNameOnLeaderboard, false);
  assert.equal(
    parseUserSettings({ showNameOnLeaderboard: true }).showNameOnLeaderboard,
    true,
  );
  assert.equal(
    parseUserSettings({ showNameOnLeaderboard: "yes" }).showNameOnLeaderboard,
    false,
  );
});

async function realizedTrade(
  store: InMemoryStore,
  user: string,
  key: string,
  pnl: number | null,
  status: "confirmed" | "pending" | "failed" = "confirmed",
) {
  const { trade } = await store.createTrade({
    userTelegramId: user, mint: MINT, side: "sell",
    usdIn: 100, idempotencyKey: key,
  });
  await store.updateTrade(trade.id, { status, realizedPnlUsd: pnl });
}

test("top pacers: realized only, anonymized unless opted in", async () => {
  const store = new InMemoryStore();
  await store.upsertUser("1", "alice", "Alice");
  await store.upsertUser("2", "bob", "Bob");
  await store.upsertUser("3", "carol", "Carol");
  await store.createWallet("1", LEADER, "enc");
  await store.createWallet("2", MINT, "enc");
  await store.updateUserSettings("2", { showNameOnLeaderboard: true });

  await realizedTrade(store, "1", "a1", 30);
  await realizedTrade(store, "1", "a2", -10);
  await realizedTrade(store, "2", "b1", 50);
  // Never counted: pending, failed, no realized PnL, no trades at all.
  await realizedTrade(store, "1", "a3", 999, "pending");
  await realizedTrade(store, "3", "c1", 999, "failed");
  await realizedTrade(store, "3", "c2", null);

  const board = await store.listPacerLeaderboard(10);
  assert.equal(board.length, 2);
  assert.equal(board[0]!.telegramId, "2");
  assert.equal(board[0]!.realizedPnlUsd, 50);
  assert.equal(board[0]!.displayName, "Bob"); // opted in
  assert.equal(board[1]!.telegramId, "1");
  assert.equal(board[1]!.realizedPnlUsd, 20);
  assert.equal(board[1]!.realizedTrades, 2);
  assert.equal(board[1]!.displayName, null); // private by default

  const text = renderPacerLeaderboard(board, "1");
  assert.match(text, /Top Pacers/);
  assert.match(text, /Bob/);
  assert.doesNotMatch(text, /Alice/);
  assert.match(text, /7xKz…F4gH/); // shortened wallet instead
  assert.match(text, /you/);
});

test("top pacers: empty state is honest", async () => {
  const store = new InMemoryStore();
  assert.deepEqual(await store.listPacerLeaderboard(), []);
  const text = renderPacerLeaderboard([], "42");
  assert.match(text, /No realized trades yet/);
  assert.match(text, /sell a position to get on the board/);
});

test("main menu + commands include Top Pacers", () => {
  const cbs = mainMenu().inline_keyboard
    .flat()
    .map((b) => ("callback_data" in b ? b.callback_data : ""));
  assert.ok(cbs.includes("menu:top-pacers"));
  assert.ok(BOT_COMMANDS.some((c) => c.command === "top"));
});

/* ------------------------ Bot integration --------------------------- */

function makeBot() {
  const store = new InMemoryStore();
  const config = loadConfig({
    BOT_TOKEN: "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
  });
  const bot = createBot(config, store);
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return {
      ok: true,
      result: {
        message_id: calls.length,
        date: 0,
        chat: { id: 42, type: "private" },
      },
    } as never;
  });
  (bot as unknown as { botInfo: unknown }).botInfo = {
    id: 1, is_bot: true, first_name: "Pacer", username: "PacerTradeBot",
    can_join_groups: true, can_read_all_group_messages: false,
    supports_inline_queries: false,
  };
  let updateId = 0;
  const from = { id: 42, is_bot: false, first_name: "Emmanuel" };
  const chat = { id: 42, type: "private" as const };
  async function tap(data: string) {
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId), from, chat_instance: "x", data,
        message: { message_id: 1, date: 0, chat },
      },
    } as never);
  }
  const texts = () =>
    calls
      .filter((c) => c.method === "sendMessage" || c.method === "editMessageText")
      .map((c) => String(c.payload.text ?? ""));
  return { store, tap, texts };
}

test("bot: leader receipts, top pacers, name toggle flows", async () => {
  const { store, tap, texts } = makeBot();
  await store.upsertLeader({
    wallet: LEADER, label: "Setter", score: 90, tier: 1,
    source: "seed:test",
    stats: {
      realizedPnlUsd30d: 5_000, winRate: 0.65, closedTrades: 40,
      medianHoldMinutes: 90, lastTradeAt: "2026-12-26T00:00:00Z",
    },
  });

  await tap(`leader:${LEADER}:0`);
  assert.match(texts().join("\n"), /Leader receipts/);
  assert.match(texts().join("\n"), /Unavailable/); // no stored trades

  await tap("menu:top-pacers");
  assert.match(texts().join("\n"), /Top Pacers/);
  assert.match(texts().join("\n"), /No realized trades yet/);

  // first_name stored on ensureUser; opt-in toggle flips the setting.
  assert.equal((await store.getUser("42"))?.firstName, "Emmanuel");
  assert.equal(
    (await store.getUserSettings("42")).showNameOnLeaderboard,
    false,
  );
  await tap("settings:leaderboard-name:on");
  assert.equal(
    (await store.getUserSettings("42")).showNameOnLeaderboard,
    true,
  );
  assert.match(texts().join("\n"), /Top Pacers name: <b>ON<\/b>/);
});
