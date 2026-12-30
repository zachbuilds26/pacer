import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../src/config.js";
import { InMemoryStore } from "../src/store.js";
import {
  formatAdminStats,
  isAdmin,
  STATS_NOT_AVAILABLE_TEXT,
} from "../src/adminStats.js";
import { BOT_COMMANDS } from "../src/bot.js";

const baseEnv = {
  BOT_TOKEN: "123456789:AAEtesttokenfortests1234567890ab",
  WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
};

test("ADMIN_TELEGRAM_IDS parsing: unset = nobody, list validated", () => {
  assert.deepEqual(loadConfig(baseEnv).adminTelegramIds, []);
  assert.deepEqual(
    loadConfig({ ...baseEnv, ADMIN_TELEGRAM_IDS: "" }).adminTelegramIds,
    [],
  );
  assert.deepEqual(
    loadConfig({ ...baseEnv, ADMIN_TELEGRAM_IDS: "111, 222,111" })
      .adminTelegramIds,
    ["111", "222"],
  );
  assert.throws(
    () => loadConfig({ ...baseEnv, ADMIN_TELEGRAM_IDS: "111,abc" }),
    /ADMIN_TELEGRAM_IDS/,
  );
});

test("isAdmin gates /stats; unset means no one, no data leak text", () => {
  assert.equal(isAdmin([], "111"), false);
  assert.equal(isAdmin(undefined, "111"), false);
  assert.equal(isAdmin(["111"], "111"), true);
  assert.equal(isAdmin(["111"], "222"), false);
  assert.match(STATS_NOT_AVAILABLE_TEXT, /isn't available/);
  assert.doesNotMatch(STATS_NOT_AVAILABLE_TEXT, /Users|Trades|volume/i);
});

test("/stats and /whoami stay out of the public command menu", () => {
  const names = BOT_COMMANDS.map((c) => c.command);
  assert.equal(names.includes("stats"), false);
  assert.equal(names.includes("whoami"), false);
});

test("getAdminStats aggregates users, wallets, follows, trades, fees", async () => {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("111", "emmanuel");
  await store.upsertUser("222", null);
  await store.createWallet("111", "WalletPubkey111", "encrypted");
  await store.follow("111", "LeaderWallet1111111111111111111111111111");
  await store.follow("222", "LeaderWallet1111111111111111111111111111");

  const confirmed = await store.createTrade({
    userTelegramId: "111",
    mint: "Mint111",
    side: "buy",
    usdIn: 25,
    idempotencyKey: "k-confirmed",
  });
  await store.updateTrade(confirmed.trade.id, {
    status: "confirmed",
    feeUsd: 0.18,
  });
  const failed = await store.createTrade({
    userTelegramId: "222",
    mint: "Mint222",
    side: "buy",
    usdIn: 10,
    idempotencyKey: "k-failed",
  });
  await store.updateTrade(failed.trade.id, { status: "failed" });
  await store.createTrade({
    userTelegramId: "222",
    mint: "Mint333",
    side: "buy",
    usdIn: 10,
    idempotencyKey: "k-pending",
  });

  await store.applyConfirmedBuy({
    userTelegramId: "111",
    mint: "Mint111",
    tokenSymbol: "TEST",
    tokenDecimals: 6,
    tokensBaseUnits: "1000000",
    costUsd: 25,
  });
  await store.createWithdrawal({
    userTelegramId: "111",
    asset: "USDC",
    amountBaseUnits: "5000000",
    destination: "DestWallet111",
    idempotencyKey: "w-1",
  });

  const stats = await store.getAdminStats();
  assert.equal(stats.totalUsers, 2);
  assert.equal(stats.usersJoined24h, 2);
  assert.equal(stats.usersJoined7d, 2);
  assert.equal(stats.walletsCreated, 1);
  assert.equal(stats.follows, 2);
  assert.deepEqual(stats.tradesByStatus, {
    pending: 1,
    submitted: 0,
    confirmed: 1,
    failed: 1,
  });
  assert.equal(stats.confirmedVolumeUsd, 25);
  assert.equal(stats.confirmedFeesUsd, 0.18);
  assert.equal(stats.openPositions, 1);
  assert.equal(stats.withdrawals, 1);

  // Far-future "now": join windows empty out, totals unchanged.
  const later = await store.getAdminStats(
    new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  );
  assert.equal(later.usersJoined24h, 0);
  assert.equal(later.usersJoined7d, 0);
  assert.equal(later.totalUsers, 2);

  const text = formatAdminStats(stats);
  assert.match(text, /Pacer stats/);
  assert.match(text, /Users: <b>2<\/b>/);
  assert.match(text, /1 confirmed/);
  assert.match(text, /Confirmed volume/);
});
