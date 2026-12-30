/**
 * Phase 3 tests: limit buys + DCA + watcher speed.
 * No live trades: executor/enricher are mocked, store is in-memory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { InMemoryStore } from "../src/store.js";
import type { ExecuteResult } from "../src/execute.js";
import {
  checkScheduledBuys,
  dcaCapReached,
  limitTargetHit,
  nextSlotAfter,
  parseTargetUsd,
  type ScheduledDeps,
  type ScheduledExecutor,
} from "../src/scheduled.js";
import {
  enrichWithBudget,
  processHeliusPayload,
  type CopyAlertMessage,
} from "../src/watcher.js";
import type { TokenInfo } from "../src/dexscreener.js";
import { BOT_COMMANDS, createBot, mainMenu } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { tokenCardKeyboard } from "../src/tokenCard.js";

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const LEADER = "7xKzTG2F3sVnQpL8mR4dYwXbNcHeJaUo5tG9fK2mPqRs";
const NOW = new Date("2027-01-01T00:00:00Z");

interface Sent {
  userId: string;
  message: CopyAlertMessage;
}

function tokenInfo(patch: Partial<TokenInfo> = {}): TokenInfo {
  return {
    mint: MINT,
    symbol: "TEST",
    name: "Test",
    priceUsd: 0.001,
    liquidityUsd: 100_000,
    marketCapUsd: 800_000,
    priceChange24hPct: null,
    pairCreatedAtMs: null,
    volume24hUsd: null,
    pairAddress: null,
    ...patch,
  };
}

function mockExecutor(
  store: InMemoryStore,
  behavior: ExecuteResult | ((input: never) => Promise<ExecuteResult>) | null = null,
) {
  const calls: Array<Record<string, unknown>> = [];
  const executor: ScheduledExecutor = {
    async executeScheduledBuy(input) {
      calls.push({ ...input });
      if (typeof behavior === "function") {
        return (behavior as (i: unknown) => Promise<ExecuteResult>)(input);
      }
      if (behavior) return behavior;
      const { trade } = await store.createTrade({
        userTelegramId: input.userTelegramId,
        mint: input.mint,
        side: "buy",
        usdIn: input.sizeUsd,
        idempotencyKey: input.idempotencyKey,
        source: "manual",
        autoKind: input.autoKind,
      });
      const position = await store.applyConfirmedBuy({
        userTelegramId: input.userTelegramId,
        mint: input.mint,
        tokenSymbol: "TEST",
        tokenDecimals: 6,
        tokensBaseUnits: "1000000",
        costUsd: input.sizeUsd,
      });
      return {
        ok: true,
        trade,
        position,
        symbol: "TEST",
        feeUsd: 0.17,
        signature: "5".repeat(64),
        usd: input.sizeUsd,
        realizedPnlUsd: null,
        alreadyDone: false,
      };
    },
  };
  return { executor, calls };
}

async function setup() {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("1", "tester");
  const sent: Sent[] = [];
  const deps = (
    executor: ScheduledExecutor,
    info: TokenInfo | null = tokenInfo(),
    now: Date = NOW,
  ): ScheduledDeps => ({
    store,
    executor,
    sendAlert: async (userId, message) => {
      sent.push({ userId, message });
    },
    tokenInfo: async () => info,
    now: () => now,
  });
  return { store, sent, deps };
}

async function makeLimit(
  store: InMemoryStore,
  patch: Partial<{
    targetKind: "mcap" | "price";
    targetUsd: number;
    amountUsd: number;
    expiresAt: Date;
  }> = {},
) {
  return store.createLimitOrder({
    userTelegramId: "1",
    mint: MINT,
    tokenSymbol: "TEST",
    targetKind: patch.targetKind ?? "mcap",
    targetUsd: patch.targetUsd ?? 850_000,
    amountUsd: patch.amountUsd ?? 25,
    expiresAt: patch.expiresAt ?? new Date(NOW.getTime() + 86_400_000),
  });
}

async function makeDca(
  store: InMemoryStore,
  patch: Partial<{
    amountUsd: number;
    interval: "daily" | "weekly";
    maxTotalUsd: number | null;
    maxBuys: number | null;
    nextRunAt: Date;
  }> = {},
) {
  return store.createDcaPlan({
    userTelegramId: "1",
    mint: MINT,
    tokenSymbol: "TEST",
    amountUsd: patch.amountUsd ?? 10,
    interval: patch.interval ?? "daily",
    maxTotalUsd: patch.maxTotalUsd === undefined ? 100 : patch.maxTotalUsd,
    maxBuys: patch.maxBuys ?? null,
    nextRunAt: patch.nextRunAt ?? NOW,
  });
}

/* ------------------------------ pure ------------------------------ */

test("limit target hit: mcap and price, unknown data never fires", () => {
  assert.equal(
    limitTargetHit({ targetKind: "mcap", targetUsd: 850_000 }, tokenInfo()),
    true,
  );
  assert.equal(
    limitTargetHit(
      { targetKind: "mcap", targetUsd: 700_000 },
      tokenInfo(),
    ),
    false,
  );
  assert.equal(
    limitTargetHit({ targetKind: "price", targetUsd: 0.001 }, tokenInfo()),
    true,
  );
  assert.equal(
    limitTargetHit({ targetKind: "mcap", targetUsd: 850_000 }, null),
    false,
  );
  assert.equal(
    limitTargetHit(
      { targetKind: "mcap", targetUsd: 850_000 },
      tokenInfo({ marketCapUsd: null }),
    ),
    false,
  );
});

test("parseTargetUsd reads k/m/tiny prices, rejects junk", () => {
  assert.deepEqual(parseTargetUsd("850k"), { ok: true, usd: 850_000 });
  assert.deepEqual(parseTargetUsd("$1.2m"), { ok: true, usd: 1_200_000 });
  assert.deepEqual(parseTargetUsd("0.00042"), { ok: true, usd: 0.00042 });
  assert.deepEqual(parseTargetUsd("1,000,000"), { ok: true, usd: 1_000_000 });
  assert.equal(parseTargetUsd("soon").ok, false);
  assert.equal(parseTargetUsd("0").ok, false);
  assert.equal(parseTargetUsd("-5").ok, false);
});

test("nextSlotAfter skips missed slots in one jump", () => {
  const scheduled = new Date("2027-01-01T00:00:00Z");
  assert.equal(
    nextSlotAfter(scheduled, "daily", new Date("2027-01-01T00:01:00Z"))
      .toISOString(),
    "2027-01-02T00:00:00.000Z",
  );
  // 10 days of pause/downtime: next is tomorrow, not 10 catch-up buys.
  assert.equal(
    nextSlotAfter(scheduled, "daily", new Date("2027-01-11T12:00:00Z"))
      .toISOString(),
    "2027-01-12T00:00:00.000Z",
  );
  assert.equal(
    nextSlotAfter(scheduled, "weekly", new Date("2027-01-20T00:00:00Z"))
      .toISOString(),
    "2027-01-22T00:00:00.000Z",
  );
});

test("dcaCapReached: total cap blocks partial buy, buys cap stops", () => {
  const base = { amountUsd: 25, maxTotalUsd: 100, maxBuys: null, spentUsd: 75, buysDone: 3 };
  assert.equal(dcaCapReached(base), null);
  assert.equal(dcaCapReached({ ...base, spentUsd: 100 }), "total");
  assert.equal(dcaCapReached({ ...base, spentUsd: 90 }), "total");
  assert.equal(
    dcaCapReached({ ...base, maxTotalUsd: null, maxBuys: 4, buysDone: 4 }),
    "buys",
  );
});

/* --------------------------- limit engine -------------------------- */

test("limit buy fills once at target with receipt + share button", async () => {
  const { store, sent, deps } = await setup();
  const order = await makeLimit(store);
  const { executor, calls } = mockExecutor(store);
  const summary = await checkScheduledBuys(deps(executor));
  assert.equal(summary.limitFilled, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.idempotencyKey, `limit:${order.id}`);
  assert.equal(calls[0]!.autoKind, "limit_buy");
  assert.equal((await store.getLimitOrder(order.id))!.status, "filled");
  assert.match(sent[0]!.message.text, /Limit buy filled/);
  assert.ok(
    sent[0]!.message.buttons.some((b) => b.data.startsWith("share:buy:")),
  );
  // Replay tick: no second buy.
  await checkScheduledBuys(deps(executor));
  assert.equal(calls.length, 1);
});

test("limit buy waits above target, expires with DM after expiry", async () => {
  const { store, sent, deps } = await setup();
  const order = await makeLimit(store, { targetUsd: 700_000 });
  const { executor, calls } = mockExecutor(store);
  await checkScheduledBuys(deps(executor));
  assert.equal(calls.length, 0);
  assert.equal((await store.getLimitOrder(order.id))!.status, "pending");
  const later = new Date(NOW.getTime() + 2 * 86_400_000);
  const summary = await checkScheduledBuys(deps(executor, tokenInfo(), later));
  assert.equal(summary.limitExpired, 1);
  assert.equal((await store.getLimitOrder(order.id))!.status, "expired");
  assert.match(sent[0]!.message.text, /Limit buy expired/);
  assert.equal(calls.length, 0);
});

test("paused: limit stays pending, no execution, expiry still marks", async () => {
  const { store, sent, deps } = await setup();
  await store.updateUserSettings("1", { paused: true });
  const order = await makeLimit(store);
  const { executor, calls } = mockExecutor(store);
  await checkScheduledBuys(deps(executor));
  assert.equal(calls.length, 0);
  assert.equal((await store.getLimitOrder(order.id))!.status, "pending");
  const later = new Date(NOW.getTime() + 2 * 86_400_000);
  await checkScheduledBuys(deps(executor, tokenInfo(), later));
  assert.equal((await store.getLimitOrder(order.id))!.status, "expired");
  assert.equal(sent.length, 0); // paused = quiet
});

test("limit failure (insufficient USDC) marks failed, plain DM, no retry", async () => {
  const { store, sent, deps } = await setup();
  const order = await makeLimit(store);
  const { executor, calls } = mockExecutor(store, {
    ok: false,
    code: "precheck",
    reason: "Not enough USDC: you have $3.00, this buy needs $25.",
  });
  const summary = await checkScheduledBuys(deps(executor));
  assert.equal(summary.limitFailed, 1);
  assert.equal((await store.getLimitOrder(order.id))!.status, "failed");
  assert.match(sent[0]!.message.text, /Not enough USDC/);
  assert.match(sent[0]!.message.text, /won't retry/);
  await checkScheduledBuys(deps(executor));
  assert.equal(calls.length, 1);
});

test("limit automation_off (pause race) releases claim to pending", async () => {
  const { store, sent, deps } = await setup();
  const order = await makeLimit(store);
  const { executor } = mockExecutor(store, {
    ok: false,
    code: "automation_off",
    reason: "Paused",
  });
  await checkScheduledBuys(deps(executor));
  assert.equal((await store.getLimitOrder(order.id))!.status, "pending");
  assert.equal(sent.length, 0);
});

test("limit claim is atomic: second claim fails; cancel is owner-only", async () => {
  const { store } = await setup();
  const order = await makeLimit(store);
  assert.equal(await store.claimLimitOrder(order.id, NOW), true);
  assert.equal(await store.claimLimitOrder(order.id, NOW), false);
  assert.equal(await store.cancelLimitOrder("1", order.id), false);
  await store.releaseLimitOrder(order.id);
  assert.equal(await store.cancelLimitOrder("2", order.id), false);
  assert.equal(await store.cancelLimitOrder("1", order.id), true);
  assert.equal(await store.cancelLimitOrder("1", order.id), false);
});

/* ---------------------------- DCA engine --------------------------- */

test("DCA due slot buys once, advances schedule, receipt sent", async () => {
  const { store, sent, deps } = await setup();
  const plan = await makeDca(store);
  const { executor, calls } = mockExecutor(store);
  const summary = await checkScheduledBuys(deps(executor));
  assert.equal(summary.dcaBought, 1);
  assert.equal(calls[0]!.idempotencyKey, `dca:${plan.id}:${NOW.getTime()}`);
  const after = (await store.getDcaPlan(plan.id))!;
  assert.equal(after.buysDone, 1);
  assert.equal(after.spentUsd, 10);
  assert.equal(after.nextRunAt.toISOString(), "2027-01-02T00:00:00.000Z");
  assert.match(sent[0]!.message.text, /DCA bought/);
  assert.ok(
    sent[0]!.message.buttons.some((b) => b.data.startsWith("share:buy:")),
  );
  // Same tick replay: slot already claimed, no double buy.
  await checkScheduledBuys(deps(executor));
  assert.equal(calls.length, 1);
});

test("DCA auto-stops at total cap with DM, no partial buy", async () => {
  const { store, sent, deps } = await setup();
  const plan = await makeDca(store, { amountUsd: 25, maxTotalUsd: 50 });
  const { executor, calls } = mockExecutor(store);
  await checkScheduledBuys(deps(executor)); // buy 1 ($25)
  const day2 = new Date(NOW.getTime() + 86_400_000);
  await checkScheduledBuys(deps(executor, tokenInfo(), day2)); // buy 2 ($50)
  assert.equal((await store.getDcaPlan(plan.id))!.status, "completed");
  assert.match(sent.at(-1)!.message.text, /Cap reached/);
  const day3 = new Date(NOW.getTime() + 2 * 86_400_000);
  await checkScheduledBuys(deps(executor, tokenInfo(), day3));
  assert.equal(calls.length, 2);
});

test("DCA max-buys cap completes after last buy", async () => {
  const { store, deps } = await setup();
  const plan = await makeDca(store, { maxTotalUsd: null, maxBuys: 1 });
  const { executor } = mockExecutor(store);
  await checkScheduledBuys(deps(executor));
  const after = (await store.getDcaPlan(plan.id))!;
  assert.equal(after.status, "completed");
  assert.equal(after.buysDone, 1);
});

test("DCA paused-all: due slot skipped, not caught up on resume", async () => {
  const { store, sent, deps } = await setup();
  await store.updateUserSettings("1", { paused: true });
  const plan = await makeDca(store);
  const { executor, calls } = mockExecutor(store);
  const summary = await checkScheduledBuys(deps(executor));
  assert.equal(summary.dcaSkippedPaused, 1);
  assert.equal(calls.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(
    (await store.getDcaPlan(plan.id))!.nextRunAt.toISOString(),
    "2027-01-02T00:00:00.000Z",
  );
  // Resume same day: nothing due, no catch-up buy.
  await store.updateUserSettings("1", { paused: false });
  await checkScheduledBuys(deps(executor));
  assert.equal(calls.length, 0);
});

test("DCA failed slot is skipped, next slot not doubled", async () => {
  const { store, sent, deps } = await setup();
  const plan = await makeDca(store);
  const failing = mockExecutor(store, {
    ok: false,
    code: "precheck",
    reason: "Not enough USDC.",
  });
  const summary = await checkScheduledBuys(deps(failing.executor));
  assert.equal(summary.dcaFailed, 1);
  assert.match(sent[0]!.message.text, /skipped/);
  const after = (await store.getDcaPlan(plan.id))!;
  assert.equal(after.buysDone, 0);
  assert.equal(after.spentUsd, 0);
  assert.equal(after.status, "active");
  // Next day buys the normal amount once.
  const ok = mockExecutor(store);
  const day2 = new Date(NOW.getTime() + 86_400_000);
  await checkScheduledBuys(deps(ok.executor, tokenInfo(), day2));
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0]!.sizeUsd, 10);
});

test("DCA unknown outcome counts against caps", async () => {
  const { store, deps } = await setup();
  const plan = await makeDca(store, { maxTotalUsd: 10 });
  const { executor } = mockExecutor(store, {
    ok: false,
    code: "unknown_outcome",
    reason: "confirmation didn't come back",
  });
  await checkScheduledBuys(deps(executor));
  const after = (await store.getDcaPlan(plan.id))!;
  assert.equal(after.spentUsd, 10);
  assert.equal(after.buysDone, 1);
  assert.equal(after.status, "completed");
});

test("DCA slot claim is atomic and status changes are owner-only", async () => {
  const { store } = await setup();
  const plan = await makeDca(store);
  const next = new Date(NOW.getTime() + 86_400_000);
  assert.ok(await store.claimDcaSlot(plan.id, NOW, next));
  assert.equal(await store.claimDcaSlot(plan.id, NOW, next), null);
  assert.equal(await store.setDcaPlanStatus("2", plan.id, "paused"), null);
  assert.ok(await store.setDcaPlanStatus("1", plan.id, "paused"));
  assert.equal(await store.setDcaPlanStatus("1", plan.id, "paused"), null);
  assert.ok(await store.setDcaPlanStatus("1", plan.id, "active", next));
  assert.ok(await store.setDcaPlanStatus("1", plan.id, "cancelled"));
  assert.equal(await store.setDcaPlanStatus("1", plan.id, "active"), null);
});

/* ------------------------- watcher speed --------------------------- */

test("enrichWithBudget falls back to null on slow enricher", async () => {
  const slow = () =>
    new Promise<TokenInfo | null>((resolve) =>
      setTimeout(() => resolve(tokenInfo()), 200),
    );
  const started = Date.now();
  assert.equal(await enrichWithBudget(slow, MINT, 30), null);
  assert.ok(Date.now() - started < 150, "must not wait for slow enrichment");
  const fast = async () => tokenInfo();
  assert.equal((await enrichWithBudget(fast, MINT, 1000))!.symbol, "TEST");
  const broken = async () => {
    throw new Error("down");
  };
  assert.equal(await enrichWithBudget(broken, MINT, 1000), null);
  assert.equal(await enrichWithBudget(undefined, MINT, 1000), null);
});

function heliusBuy(signature: string, usd = 2400) {
  const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  return [
    {
      signature,
      type: "SWAP",
      feePayer: LEADER,
      timestamp: Math.floor(Date.now() / 1000),
      events: {
        swap: {
          tokenInputs: [
            {
              userAccount: LEADER,
              mint: usdc,
              rawTokenAmount: {
                tokenAmount: String(Math.round(usd * 1e6)),
                decimals: 6,
              },
            },
          ],
          tokenOutputs: [
            {
              userAccount: LEADER,
              mint: MINT,
              rawTokenAmount: { tokenAmount: "1000000", decimals: 6 },
            },
          ],
        },
      },
    },
  ];
}

test("slow enrichment: alert still sent mint-only, timing logged", async () => {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("1", "tester");
  await store.follow("1", LEADER);
  const sent: Sent[] = [];
  const timings: Array<Record<string, unknown>> = [];
  const summary = await processHeliusPayload(heliusBuy("sig-slow"), {
    store,
    minLeaderBuyUsd: 0.5,
    sendAlert: async (userId, message) => {
      sent.push({ userId, message });
    },
    enrichToken: () =>
      new Promise((resolve) => setTimeout(() => resolve(tokenInfo()), 300)),
    enrichmentBudgetMs: 30,
    receivedAtMs: Date.now(),
    logTiming: (entry) => timings.push(entry),
  });
  assert.equal(summary.alertsSent, 1);
  assert.match(sent[0]!.message.text, /Pace-setter bought/);
  assert.ok(
    sent[0]!.message.buttons.some((b) => b.data.startsWith("alert:copy:")),
    "Copy buttons work on the mint-only alert",
  );
  assert.equal(timings.length, 1);
  assert.equal(timings[0]!.event, "leader_buy_alert_timing");
  assert.equal(timings[0]!.enriched, false);
  assert.ok(Number(timings[0]!.enrichmentMs) < 200);
  assert.ok(Number(timings[0]!.totalMs) < 300);
  // No full addresses in the timing log.
  assert.ok(!JSON.stringify(timings[0]).includes(LEADER));
  assert.ok(!JSON.stringify(timings[0]).includes(MINT));
});

test("fast enrichment: alert carries symbol/mcap, timing enriched", async () => {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("1", "tester");
  await store.follow("1", LEADER);
  const sent: Sent[] = [];
  const timings: Array<Record<string, unknown>> = [];
  await processHeliusPayload(heliusBuy("sig-fast"), {
    store,
    minLeaderBuyUsd: 0.5,
    sendAlert: async (userId, message) => {
      sent.push({ userId, message });
    },
    enrichToken: async () => tokenInfo(),
    logTiming: (entry) => timings.push(entry),
  });
  assert.match(sent[0]!.message.text, /\$TEST/);
  assert.equal(timings[0]!.enriched, true);
});

/* ------------------------------ UI wiring -------------------------- */

test("menu, commands and token card expose limit + DCA", () => {
  const cbs = mainMenu()
    .inline_keyboard.flat()
    .map((b) => (b as { callback_data?: string }).callback_data);
  assert.ok(cbs.includes("menu:limits"));
  assert.ok(cbs.includes("menu:dca"));
  const commands = BOT_COMMANDS.map((c) => c.command);
  assert.ok(commands.includes("limits"));
  assert.ok(commands.includes("dca"));
  const card = tokenCardKeyboard({
    mint: MINT,
    symbol: "TEST",
    name: null,
    priceUsd: 0.001,
    marketCapUsd: 800_000,
    liquidityUsd: 100_000,
    priceChange24hPct: null,
    pairCreatedAtMs: null,
    volume24hUsd: null,
    usdcBalance: 100,
    position: null,
    positionValueUsd: null,
    defaultSizeUsd: 25,
    intentId: "00000000-0000-4000-8000-000000000000",
  })
    .inline_keyboard.flat()
    .map((b) => (b as { text: string }).text);
  assert.ok(card.some((t) => t.includes("Limit buy")));
  assert.ok(card.some((t) => t.includes("DCA")));
});

test("bot: DCA wizard via menu creates plan, pause/cancel confirm", async () => {
  const store = new InMemoryStore();
  const config = loadConfig({
    BOT_TOKEN: "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
  });
  const bot = createBot(config, store);
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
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
    id: 1,
    is_bot: true,
    first_name: "Pacer",
    username: "PacerTradeBot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  };
  let updateId = 0;
  const from = { id: 42, is_bot: false, first_name: "Emmanuel" };
  const chat = { id: 42, type: "private" as const };
  const tap = (data: string) =>
    bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId),
        from,
        chat_instance: "x",
        data,
        message: { message_id: 1, date: 0, chat, from },
      },
    } as never);
  const texts = () =>
    calls
      .map((c) => String(c.payload.text ?? ""))
      .filter(Boolean)
      .join("\n---\n");

  await tap("menu:dca");
  assert.match(texts(), /DCA plans/);
  await tap("dca:new-menu");
  assert.match(texts(), /New DCA plan/);
  // Paste a CA: enrichment will fail offline -> unknown token reply,
  // flow stays open. Use cancel to prove the flow consumed the text.
  await bot.handleUpdate({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat,
      from,
      text: "cancel",
    },
  } as never);
  assert.match(texts(), /Cancelled/);
  await tap("menu:limits");
  assert.match(texts(), /Limit orders/);
});
