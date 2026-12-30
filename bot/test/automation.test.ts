/**
 * Phase 2 automation tests. No live trades: executor/store are
 * mocked or in-memory, Vibed is a fabricated mock (same pattern as
 * execute.test.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { USDC_MINT } from "../src/config.js";
import {
  InMemoryStore,
  mergeBuy,
  mergeSell,
  parseUserSettings,
  type PositionRecord,
} from "../src/store.js";
import { ensureWallet } from "../src/wallet.js";
import {
  signedTxSignature,
  TradeExecutor,
  type ExecuteResult,
} from "../src/execute.js";
import type { TradeRequest, VibedClient } from "../src/vibed.js";
import {
  checkPositionAutomation,
  evaluatePositionAutomation,
  FailureLimiter,
  handleAutoCopy,
  autoCopySellPlan,
  handleAutoCopySell,
  proportionalCopySellPct,
  type AutomationDeps,
  type AutomationExecutor,
} from "../src/automation.js";
import {
  processHeliusPayload,
  type CopyAlertMessage,
} from "../src/watcher.js";
import { runMonitorOnce } from "../src/monitor.js";

const LEADER = "7xKzTG2F3sVnQpL8mR4dYwXbNcHeJaUo5tG9fK2mPqRs";
const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const MASTER_KEY = randomBytes(32);

/* ------------------------------ helpers ------------------------------ */

interface Sent {
  userId: string;
  message: CopyAlertMessage;
}

function mockExecutor(
  store: InMemoryStore,
  behavior: {
    copy?: ExecuteResult | ((input: never) => Promise<ExecuteResult>);
    sell?: ExecuteResult | ((input: never) => Promise<ExecuteResult>);
  } = {},
) {
  const calls: Array<{ kind: string; input: Record<string, unknown> }> = [];
  const okResult = async (
    userTelegramId: string,
    side: "buy" | "sell",
  ): Promise<ExecuteResult> => {
    const { trade } = await store.createTrade({
      userTelegramId,
      mint: MINT,
      side,
      usdIn: 25,
      idempotencyKey: `mock-${randomBytes(6).toString("hex")}`,
      autoKind: side === "buy" ? "auto_copy" : "auto_copy_sell",
    });
    const position =
      (await store.listOpenPositions(userTelegramId))[0] ??
      (await store.applyConfirmedBuy({
        userTelegramId,
        mint: MINT,
        tokenSymbol: "TEST",
        tokenDecimals: 6,
        tokensBaseUnits: "1000000",
        costUsd: 25,
      }));
    return {
      ok: true,
      trade,
      position,
      symbol: "TEST",
      feeUsd: 0.17,
      signature: "5".repeat(64),
      usd: 25,
      realizedPnlUsd: side === "sell" ? 5 : null,
      alreadyDone: false,
    };
  };
  const executor: AutomationExecutor = {
    async executeCopy(input) {
      calls.push({ kind: "copy", input: { ...input } });
      // Mirror the real executor's alert claim (replay dedupe).
      await store.recordCopyIntent(input.alertId, input.userTelegramId, input.sizeUsd).catch(() => {});
      if (typeof behavior.copy === "function") {
        return (behavior.copy as (i: unknown) => Promise<ExecuteResult>)(input);
      }
      return behavior.copy ?? okResult(input.userTelegramId, "buy");
    },
    async executeSell(input) {
      calls.push({ kind: "sell", input: { ...input } });
      if (typeof behavior.sell === "function") {
        return (behavior.sell as (i: unknown) => Promise<ExecuteResult>)(input);
      }
      return behavior.sell ?? okResult(input.userTelegramId, "sell");
    },
  };
  return { executor, calls };
}

async function setupStore(userId = "1") {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser(userId, "tester");
  await ensureWallet(store, MASTER_KEY, userId);
  await store.follow(userId, LEADER);
  return store;
}

function deps(
  store: InMemoryStore,
  executor: AutomationExecutor,
  sent: Sent[],
): AutomationDeps {
  return {
    store,
    executor,
    sendAlert: async (userId, message) => {
      sent.push({ userId, message });
    },
    maxCopyUsd: 100,
    failureLimiter: new FailureLimiter(),
  };
}

async function leaderTrade(
  store: InMemoryStore,
  side: "buy" | "sell",
  usd: number | null,
  sig = `sig-${randomBytes(6).toString("hex")}`,
) {
  const { trade } = await store.recordLeaderTrade({
    leaderWallet: LEADER,
    mint: MINT,
    side,
    usd,
    txSignature: sig,
    occurredAt: new Date(),
  });
  return trade;
}

async function openPosition(
  store: InMemoryStore,
  userId = "1",
  costUsd = 100,
): Promise<PositionRecord> {
  return store.applyConfirmedBuy({
    userTelegramId: userId,
    mint: MINT,
    tokenSymbol: "TEST",
    tokenDecimals: 6,
    tokensBaseUnits: "1000000",
    costUsd,
  });
}

function heliusSwap(signature: string, side: "buy" | "sell", usd = 2400) {
  const usdcFlow = {
    userAccount: LEADER,
    tokenAccount: "ata-usdc",
    mint: USDC_MINT,
    rawTokenAmount: {
      tokenAmount: String(Math.round(usd * 1e6)),
      decimals: 6,
    },
  };
  const tokenFlow = {
    userAccount: LEADER,
    tokenAccount: "ata-token",
    mint: MINT,
    rawTokenAmount: { tokenAmount: "5000000000", decimals: 5 },
  };
  return {
    signature,
    timestamp: Math.floor(Date.now() / 1000),
    type: "SWAP",
    feePayer: LEADER,
    events: {
      swap:
        side === "buy"
          ? { tokenInputs: [usdcFlow], tokenOutputs: [tokenFlow] }
          : { tokenInputs: [tokenFlow], tokenOutputs: [usdcFlow] },
    },
  };
}

/* --------------------------- pure logic ------------------------------ */

test("evaluatePositionAutomation: TP, SL, trailing, peak, one trigger only", () => {
  const base = {
    valueUsd: 150,
    takeProfitPct: 50,
    stopLossPct: 30,
    trailingPct: null,
    peakValueUsd: null,
  };
  assert.equal(
    evaluatePositionAutomation({ ...base, pnlPct: 50 }).trigger,
    "take_profit",
  );
  assert.equal(
    evaluatePositionAutomation({ ...base, pnlPct: 49.9 }).trigger,
    null,
  );
  assert.equal(
    evaluatePositionAutomation({ ...base, pnlPct: -30 }).trigger,
    "stop_loss",
  );
  // Trailing: peak updates up, drop from peak fires.
  const armed = {
    pnlPct: 20,
    takeProfitPct: null,
    stopLossPct: null,
    trailingPct: 20,
    peakValueUsd: 100,
  };
  const up = evaluatePositionAutomation({ ...armed, valueUsd: 130 });
  assert.equal(up.trigger, null);
  assert.equal(up.newPeakValueUsd, 130);
  const down = evaluatePositionAutomation({
    ...armed,
    valueUsd: 104, // -20% from 130 peak
    peakValueUsd: 130,
  });
  assert.equal(down.trigger, "trailing_sell");
  assert.equal(down.newPeakValueUsd, 130);
  // Arming (no peak yet) never fires instantly.
  assert.equal(
    evaluatePositionAutomation({
      ...armed,
      valueUsd: 80,
      peakValueUsd: null,
    }).trigger,
    null,
  );
  // Multiple triggers same tick -> exactly one (stop-loss first).
  assert.equal(
    evaluatePositionAutomation({
      pnlPct: -40,
      valueUsd: 60,
      takeProfitPct: null,
      stopLossPct: 30,
      trailingPct: 10,
      peakValueUsd: 100,
    }).trigger,
    "stop_loss",
  );
  // Trailing + TP both true -> trailing (protect the peak).
  assert.equal(
    evaluatePositionAutomation({
      pnlPct: 60,
      valueUsd: 160,
      takeProfitPct: 50,
      stopLossPct: null,
      trailingPct: 20,
      peakValueUsd: 200,
    }).trigger,
    "trailing_sell",
  );
});

test("proportionalCopySellPct: estimate, caps, 50% fallback", () => {
  assert.deepEqual(
    proportionalCopySellPct({ sellUsd: 250, priorBuysUsd: 1000, priorSellsUsd: 0 }),
    { percent: 25, estimated: true },
  );
  // Prior sells shrink net invested: bought 1000, sold 500, sells 500 -> all.
  assert.deepEqual(
    proportionalCopySellPct({ sellUsd: 500, priorBuysUsd: 1000, priorSellsUsd: 500 }),
    { percent: 100, estimated: true },
  );
  // Price doubled, full exit proceeds 2000 on 1000 in -> capped 100.
  assert.equal(
    proportionalCopySellPct({ sellUsd: 2000, priorBuysUsd: 1000, priorSellsUsd: 0 }).percent,
    100,
  );
  // Dust relative to position -> floored at 10.
  assert.equal(
    proportionalCopySellPct({ sellUsd: 10, priorBuysUsd: 1000, priorSellsUsd: 0 }).percent,
    10,
  );
  for (const input of [
    { sellUsd: null, priorBuysUsd: 1000, priorSellsUsd: 0 },
    { sellUsd: 100, priorBuysUsd: 0, priorSellsUsd: 0 },
    { sellUsd: 100, priorBuysUsd: 500, priorSellsUsd: 500 },
  ]) {
    assert.deepEqual(proportionalCopySellPct(input), {
      percent: 50,
      estimated: false,
    });
  }
});

test("defaults are OFF; daily cap defaults to $100 and validates", async () => {
  const store = await setupStore();
  const follow = await store.getFollow("1", LEADER);
  assert.equal(follow?.autoCopy, false);
  assert.equal(follow?.autoCopySell, false);
  const position = await openPosition(store);
  assert.equal(position.takeProfitPct, null);
  assert.equal(position.stopLossPct, null);
  assert.equal(position.trailingPct, null);
  assert.equal(parseUserSettings({}).autoDailyCapUsd, 100);
  assert.equal(parseUserSettings({ autoDailyCapUsd: 250 }).autoDailyCapUsd, 250);
  assert.equal(parseUserSettings({ autoDailyCapUsd: 5 }).autoDailyCapUsd, 100);
  assert.equal(parseUserSettings({ autoDailyCapUsd: "x" }).autoDailyCapUsd, 100);
});

/* ------------------------------ store -------------------------------- */

test("store: follow automation, daily-cap sum, claim once-only, ownership", async () => {
  const store = await setupStore();
  await store.updateFollowAutomation("1", LEADER, {
    autoCopy: true,
    copySizeUsd: 25,
  });
  const follow = await store.getFollow("1", LEADER);
  assert.equal(follow?.autoCopy, true);
  assert.equal(follow?.copySizeUsd, 25);
  assert.equal(await store.getFollow("1", MINT), null);

  const since = new Date(Date.now() - 60_000);
  const mk = async (key: string, autoKind: "auto_copy" | null, usd: number) =>
    store.createTrade({
      userTelegramId: "1",
      mint: MINT,
      side: "buy",
      usdIn: usd,
      idempotencyKey: key,
      autoKind,
    });
  const a = await mk("a", "auto_copy", 25);
  await store.updateTrade(a.trade.id, { status: "confirmed" });
  await mk("b", "auto_copy", 10); // pending counts (in-flight)
  const c = await mk("c", "auto_copy", 50);
  await store.updateTrade(c.trade.id, { status: "failed" }); // excluded
  await mk("d", null, 25); // manual excluded
  assert.equal(await store.sumAutoCopyUsdSince("1", since), 35);

  const position = await openPosition(store);
  assert.equal(await store.claimPositionAutoSell(position.id), true);
  assert.equal(await store.claimPositionAutoSell(position.id), false);
  await store.releasePositionAutoSell(position.id);
  assert.equal(await store.claimPositionAutoSell(position.id), true);
  await store.clearPositionAutomation(position.id);
  assert.equal(
    (await store.getPositionById(position.id))?.autoSellClaimedAt,
    null,
  );
  // Ownership: another user cannot arm rules on this position.
  assert.equal(
    await store.updatePositionAutomation("2", position.id, {
      takeProfitPct: 50,
    }),
    null,
  );
  const armed = await store.updatePositionAutomation("1", position.id, {
    takeProfitPct: 50,
    trailingPct: 20,
    peakValueUsd: 120,
  });
  assert.equal(armed?.takeProfitPct, 50);
  await store.updatePositionPeak(position.id, 110); // never lowers
  assert.equal((await store.getPositionById(position.id))?.peakValueUsd, 120);
  await store.updatePositionPeak(position.id, 150);
  assert.equal((await store.getPositionById(position.id))?.peakValueUsd, 150);
});

test("mergeBuy reopen clears stale rules; mergeSell scales/clears peak", async () => {
  const store = await setupStore();
  const position = await openPosition(store);
  await store.updatePositionAutomation("1", position.id, {
    takeProfitPct: 50,
    trailingPct: 20,
    peakValueUsd: 200,
  });
  const armed = (await store.getPositionById(position.id))!;
  const partial = mergeSell(armed, "500000", 60);
  assert.equal(partial.position.peakValueUsd, 100); // scaled with remaining half
  assert.equal(partial.position.takeProfitPct, 50);
  const closed = mergeSell(armed, "1000000", 120);
  assert.equal(closed.position.status, "closed");
  assert.equal(closed.position.takeProfitPct, null);
  assert.equal(closed.position.peakValueUsd, null);
  const reopened = mergeBuy(closed.position, {
    userTelegramId: "1",
    mint: MINT,
    tokenSymbol: "TEST",
    tokenDecimals: 6,
    tokensBaseUnits: "1000000",
    costUsd: 50,
  });
  assert.equal(reopened.takeProfitPct, null);
  assert.equal(reopened.trailingPct, null);
  assert.equal(reopened.autoSellClaimedAt, null);
});

/* ---------------------------- auto-copy ------------------------------ */

test("handleAutoCopy: off falls through to manual, executor untouched", async () => {
  const store = await setupStore();
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const trade = await leaderTrade(store, "buy", 1000);
  const { alert } = await store.createAlert(
    "1",
    trade.id,
    new Date(Date.now() + 600_000),
  );
  const outcome = await handleAutoCopy(
    {
      userTelegramId: "1",
      alert,
      trade,
      leader: null,
      tokenSymbol: "TEST",
      follow: (await store.getFollow("1", LEADER))!,
      settings: await store.getUserSettings("1"),
    },
    deps(store, executor, sent),
  );
  assert.equal(outcome, "manual");
  assert.equal(calls.length, 0);
  assert.equal(sent.length, 0);
});

test("handleAutoCopy: on executes set amount and sends receipt + share button", async () => {
  const store = await setupStore();
  await store.updateFollowAutomation("1", LEADER, {
    autoCopy: true,
    copySizeUsd: 25,
  });
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const trade = await leaderTrade(store, "buy", 1000);
  const { alert } = await store.createAlert(
    "1",
    trade.id,
    new Date(Date.now() + 600_000),
  );
  const outcome = await handleAutoCopy(
    {
      userTelegramId: "1",
      alert,
      trade,
      leader: null,
      tokenSymbol: "TEST",
      follow: (await store.getFollow("1", LEADER))!,
      settings: await store.getUserSettings("1"),
    },
    deps(store, executor, sent),
  );
  assert.equal(outcome, "handled");
  assert.equal(calls[0]?.input.sizeUsd, 25);
  assert.deepEqual(calls[0]?.input.auto, {
    dailyCapUsd: 100,
    now: (calls[0]?.input.auto as { now: Date }).now,
  });
  assert.match(sent[0]!.message.text, /Auto-copied/);
  assert.match(sent[0]!.message.text, /solscan\.io\/tx\//);
  assert.ok(
    sent[0]!.message.buttons.some((b) => b.data.startsWith("share:buy:")),
  );
});

test("handleAutoCopy: cap/failure DMs are plain, offer manual buttons, rate-limited", async () => {
  const store = await setupStore();
  await store.updateFollowAutomation("1", LEADER, {
    autoCopy: true,
    copySizeUsd: 25,
  });
  const sent: Sent[] = [];
  const { executor } = mockExecutor(store, {
    copy: {
      ok: false,
      code: "cap_exceeded",
      reason: "Daily auto-copy cap reached.",
    },
  });
  const d = deps(store, executor, sent);
  for (let i = 0; i < 2; i++) {
    const trade = await leaderTrade(store, "buy", 1000);
    const { alert } = await store.createAlert(
      "1",
      trade.id,
      new Date(Date.now() + 600_000),
    );
    await handleAutoCopy(
      {
        userTelegramId: "1",
        alert,
        trade,
        leader: null,
        tokenSymbol: "TEST",
        follow: (await store.getFollow("1", LEADER))!,
        settings: await store.getUserSettings("1"),
      },
      d,
    );
  }
  assert.equal(sent.length, 1); // second failure notice rate-limited
  assert.match(sent[0]!.message.text, /cap reached/);
  assert.ok(
    sent[0]!.message.buttons.some((b) => b.data.startsWith("alert:copy:")),
  );
});

/* --------------------------- auto copy-sell -------------------------- */

test("handleAutoCopySell: proportional estimate + receipt explains it", async () => {
  const store = await setupStore();
  await store.updateFollowAutomation("1", LEADER, { autoCopySell: true });
  const position = await openPosition(store);
  await leaderTrade(store, "buy", 1000); // prior leader buy
  const sell = await leaderTrade(store, "sell", 250);
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const outcome = await handleAutoCopySell(
    {
      userTelegramId: "1",
      trade: sell,
      leader: null,
      tokenSymbol: "TEST",
      follow: (await store.getFollow("1", LEADER))!,
      position,
    },
    deps(store, executor, sent),
  );
  assert.equal(outcome, "handled");
  assert.equal(calls[0]?.input.percent, 25);
  assert.equal(
    calls[0]?.input.idempotencyKey,
    `auto-copy-sell:${sell.id}:1`,
  );
  assert.match(sent[0]!.message.text, /sold <b>25%<\/b>/);
  assert.match(sent[0]!.message.text, /estimated/);
});

test("autoCopySellPlan: chosen % wins, null matches leader", () => {
  assert.deepEqual(
    autoCopySellPlan({ chosenPct: 75, sellUsd: 250, priorBuysUsd: 1000, priorSellsUsd: 0 }),
    { percent: 75, estimated: false, mode: "chosen" },
  );
  assert.deepEqual(
    autoCopySellPlan({ chosenPct: null, sellUsd: 250, priorBuysUsd: 1000, priorSellsUsd: 0 }),
    { percent: 25, estimated: true, mode: "match" },
  );
  assert.equal(
    autoCopySellPlan({ chosenPct: 0, sellUsd: null, priorBuysUsd: 0, priorSellsUsd: 0 }).percent,
    50,
  );
});

test("handleAutoCopySell: chosen % overrides proportional, receipt says so", async () => {
  const store = await setupStore();
  await store.updateFollowAutomation("1", LEADER, {
    autoCopySell: true,
    autoCopySellPct: 75,
  });
  assert.equal((await store.getFollow("1", LEADER))?.autoCopySellPct, 75);
  const position = await openPosition(store);
  await leaderTrade(store, "buy", 1000);
  const sell = await leaderTrade(store, "sell", 250); // proportional would be 25%
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const outcome = await handleAutoCopySell(
    {
      userTelegramId: "1",
      trade: sell,
      leader: null,
      tokenSymbol: "TEST",
      follow: (await store.getFollow("1", LEADER))!,
      position,
    },
    deps(store, executor, sent),
  );
  assert.equal(outcome, "handled");
  assert.equal(calls[0]?.input.percent, 75);
  assert.match(sent[0]!.message.text, /Your chosen 75%/);
  // Back to Match leader persists as null.
  await store.updateFollowAutomation("1", LEADER, { autoCopySellPct: null });
  assert.equal((await store.getFollow("1", LEADER))?.autoCopySellPct, null);
});

test("handleAutoCopySell: unknown size is manual-only; known size fallback sells half; paused does nothing", async () => {
  const store = await setupStore();
  await store.updateFollowAutomation("1", LEADER, { autoCopySell: true });
  const position = await openPosition(store);
  const sell = await leaderTrade(store, "sell", null); // USD unknown
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  // Unknown-size leader sell: NO auto-sell, manual alert only.
  const unknownOutcome = await handleAutoCopySell(
    {
      userTelegramId: "1",
      trade: sell,
      leader: null,
      tokenSymbol: "TEST",
      follow: (await store.getFollow("1", LEADER))!,
      position,
    },
    deps(store, executor, sent),
  );
  assert.equal(unknownOutcome, "manual");
  assert.equal(calls.length, 0);
  const knownSell = await leaderTrade(store, "sell", 500);
  await handleAutoCopySell(
    {
      userTelegramId: "1",
      trade: knownSell,
      leader: null,
      tokenSymbol: "TEST",
      follow: (await store.getFollow("1", LEADER))!,
      position,
    },
    deps(store, executor, sent),
  );
  assert.equal(calls[0]?.input.percent, 50);
  assert.match(sent[0]!.message.text, /sold half \(50%\)/);

  await store.updateUserSettings("1", { paused: true });
  const sell2 = await leaderTrade(store, "sell", 100);
  const outcome = await handleAutoCopySell(
    {
      userTelegramId: "1",
      trade: sell2,
      leader: null,
      tokenSymbol: "TEST",
      follow: (await store.getFollow("1", LEADER))!,
      position,
    },
    deps(store, executor, sent),
  );
  assert.equal(outcome, "handled");
  assert.equal(calls.length, 1); // paused: no second execution
});

/* ------------------------- TP/SL/trailing ---------------------------- */

test("checkPositionAutomation: TP sells all once, clears rules, receipt", async () => {
  const store = await setupStore();
  const position = await openPosition(store, "1", 100);
  await store.updatePositionAutomation("1", position.id, {
    takeProfitPct: 50,
  });
  const armed = (await store.getPositionById(position.id))!;
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const d = deps(store, executor, sent);
  assert.equal(
    await checkPositionAutomation(
      { position: armed, valueUsd: 140, pnlPct: 40 },
      d,
    ),
    false,
  );
  assert.equal(
    await checkPositionAutomation(
      { position: armed, valueUsd: 160, pnlPct: 60 },
      d,
    ),
    true,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.input.percent, 100);
  assert.equal(calls[0]?.input.autoKind, "take_profit");
  assert.match(sent[0]!.message.text, /Take profit hit/);
  const after = await store.getPositionById(position.id);
  assert.equal(after?.takeProfitPct, null);
  assert.equal(after?.autoSellClaimedAt, null);
});

test("checkPositionAutomation: trailing persists peak then triggers", async () => {
  const store = await setupStore();
  const position = await openPosition(store, "1", 100);
  await store.updatePositionAutomation("1", position.id, {
    trailingPct: 20,
    peakValueUsd: 100,
  });
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const d = deps(store, executor, sent);
  let current = (await store.getPositionById(position.id))!;
  await checkPositionAutomation(
    { position: current, valueUsd: 200, pnlPct: 100 },
    d,
  );
  assert.equal((await store.getPositionById(position.id))?.peakValueUsd, 200);
  current = (await store.getPositionById(position.id))!;
  await checkPositionAutomation(
    { position: current, valueUsd: 170, pnlPct: 70 },
    d,
  );
  assert.equal(calls.length, 0); // -15% from peak: not yet
  current = (await store.getPositionById(position.id))!;
  await checkPositionAutomation(
    { position: current, valueUsd: 160, pnlPct: 60 },
    d,
  );
  assert.equal(calls.length, 1); // -20% from peak: sell
  assert.equal(calls[0]?.input.autoKind, "trailing_sell");
  assert.match(sent[0]!.message.text, /Trailing sell hit/);
});

test("checkPositionAutomation: definite failure releases claim; unknown keeps it", async () => {
  const store = await setupStore();
  const position = await openPosition(store, "1", 100);
  await store.updatePositionAutomation("1", position.id, {
    stopLossPct: 30,
  });
  const armed = (await store.getPositionById(position.id))!;
  const sent: Sent[] = [];
  const failing = mockExecutor(store, {
    sell: {
      ok: false,
      code: "precheck",
      reason: "Your wallet needs a little SOL for network fees.",
    },
  });
  const d = deps(store, failing.executor, sent);
  await checkPositionAutomation(
    { position: armed, valueUsd: 60, pnlPct: -40 },
    d,
  );
  assert.equal(
    (await store.getPositionById(position.id))?.autoSellClaimedAt,
    null,
  );
  assert.match(sent[0]!.message.text, /couldn't sell/);
  assert.match(sent[0]!.message.text, /needs a little SOL/);
  // Retry next tick attempts again but failure DM is rate-limited.
  await checkPositionAutomation(
    { position: armed, valueUsd: 60, pnlPct: -40 },
    d,
  );
  assert.equal(failing.calls.length, 2);
  assert.equal(sent.length, 1);

  const unknown = mockExecutor(store, {
    sell: { ok: false, code: "unknown_outcome", reason: "Check /positions." },
  });
  await checkPositionAutomation(
    { position: armed, valueUsd: 60, pnlPct: -40 },
    deps(store, unknown.executor, sent),
  );
  assert.notEqual(
    (await store.getPositionById(position.id))?.autoSellClaimedAt,
    null,
  );
  // Claimed: further ticks never re-sell.
  await checkPositionAutomation(
    { position: armed, valueUsd: 60, pnlPct: -40 },
    deps(store, unknown.executor, sent),
  );
  assert.equal(unknown.calls.length, 1);
});

/* ------------------------- watcher integration ----------------------- */

test("watcher: auto-copy on owns the buy (no manual alert), replay deduped", async () => {
  const store = await setupStore();
  await store.updateFollowAutomation("1", LEADER, {
    autoCopy: true,
    copySizeUsd: 25,
  });
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const d = deps(store, executor, sent);
  const watcherDeps = {
    store,
    minLeaderBuyUsd: 0.5,
    sendAlert: d.sendAlert,
    // Known liquidity: unknown liquidity is manual-alert only now.
    enrichToken: async (mint: string) => ({
      mint, symbol: "TEST", name: null, priceUsd: 1,
      liquidityUsd: 100_000, marketCapUsd: 1_000_000,
      priceChange24hPct: null, pairCreatedAtMs: null, volume24hUsd: null,
    }),
    automation: {
      autoCopy: (input: Parameters<typeof handleAutoCopy>[0]) =>
        handleAutoCopy(input, d),
      autoCopySell: (input: Parameters<typeof handleAutoCopySell>[0]) =>
        handleAutoCopySell(input, d),
    },
  };
  const first = await processHeliusPayload(
    [heliusSwap("sig-auto-1", "buy")],
    watcherDeps,
  );
  assert.equal(first.autoHandled, 1);
  assert.equal(first.alertsSent, 0);
  assert.equal(calls.length, 1);
  assert.match(sent[0]!.message.text, /Auto-copied/);
  const replay = await processHeliusPayload(
    [heliusSwap("sig-auto-1", "buy")],
    watcherDeps,
  );
  assert.equal(replay.duplicates, 1);
  assert.equal(calls.length, 1);
});

test("watcher: paused gets nothing; alerts-off still auto copy-sells, manual stays silent", async () => {
  const store = await setupStore();
  await openPosition(store);
  await store.updateFollowAutomation("1", LEADER, { autoCopySell: true });
  await store.updateUserSettings("1", { alertsEnabled: false });
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const d = deps(store, executor, sent);
  const watcherDeps = {
    store,
    minLeaderBuyUsd: 0.5,
    sendAlert: d.sendAlert,
    automation: {
      autoCopy: (input: Parameters<typeof handleAutoCopy>[0]) =>
        handleAutoCopy(input, d),
      autoCopySell: (input: Parameters<typeof handleAutoCopySell>[0]) =>
        handleAutoCopySell(input, d),
    },
  };
  const summary = await processHeliusPayload(
    [heliusSwap("sig-sell-auto", "sell", 500)],
    watcherDeps,
  );
  assert.equal(summary.autoHandled, 1);
  assert.equal(summary.copySellAlertsSent, 0);
  assert.equal(calls.length, 1);

  await store.updateUserSettings("1", { paused: true });
  const paused = await processHeliusPayload(
    [heliusSwap("sig-buy-paused", "buy")],
    watcherDeps,
  );
  assert.equal(paused.alertsSent, 0);
  assert.equal(paused.autoHandled, 0);
  assert.equal(calls.length, 1);
});

/* ------------------------- monitor integration ----------------------- */

test("monitor: armed TP executes with alerts off; pause stops it", async () => {
  const store = await setupStore();
  const position = await openPosition(store, "1", 10); // 1 token
  await store.updatePositionAutomation("1", position.id, {
    takeProfitPct: 50,
  });
  await store.updateUserSettings("1", { alertsEnabled: false });
  const sent: Sent[] = [];
  const { executor, calls } = mockExecutor(store);
  const d = deps(store, executor, sent);
  const monitorDeps = {
    store,
    sendAlert: d.sendAlert,
    automation: {
      checkPosition: (input: Parameters<typeof checkPositionAutomation>[0]) =>
        checkPositionAutomation(input, d),
    },
    priceUsd: async () => 16, // +60%
    getBalancesFn: async () => ({ sol: 0, usdc: 0 }),
    depositWatch: false,
  };
  const first = await runMonitorOnce(monitorDeps);
  assert.equal(first.autoSellsAttempted, 1);
  assert.equal(first.pnlAlertsSent, 0);
  assert.equal(calls.length, 1);

  // Re-arm and pause: nothing executes.
  await store.updatePositionAutomation("1", position.id, {
    takeProfitPct: 50,
  });
  await store.updateUserSettings("1", { paused: true });
  const second = await runMonitorOnce(monitorDeps);
  assert.equal(second.autoSellsAttempted, 0);
  assert.equal(calls.length, 1);
});

/* --------------------- real executor auto gates ---------------------- */

async function fabricatedTxBase64(payer: string): Promise<string> {
  const blockhash = new PublicKey(new Uint8Array(32).fill(7)).toBase58();
  const message = new TransactionMessage({
    payerKey: new PublicKey(payer),
    recentBlockhash: blockhash as never,
    instructions: [
      // Benign memo instruction (a System transfer would now be
      // refused by the blind-signing guard, as it should be).
      new TransactionInstruction({
        programId: new PublicKey(
          "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
        ),
        keys: [{ pubkey: new PublicKey(payer), isSigner: true, isWritable: false }],
        data: Buffer.from("pacer-test"),
      }),
    ],
  });
  return Buffer.from(
    new VersionedTransaction(message.compileToV0Message()).serialize(),
  ).toString("base64");
}

function mockVibed() {
  const calls: string[] = [];
  const vibed: VibedClient = {
    async quote(req: TradeRequest) {
      calls.push(`quote:${req.side}`);
      return req.side === "buy"
        ? {
            amountIn: String((req.usd ?? 0) * 1_000_000),
            amountOut: "1000000",
            minAmountOut: "990000",
            feeOut: "175000",
            partnerFee: "125000",
            route: null,
          }
        : {
            amountIn: req.amount ?? "0",
            amountOut: "20000000",
            minAmountOut: "19800000",
            feeOut: "140000",
            partnerFee: "100000",
            route: null,
          };
    },
    async build(req: TradeRequest) {
      calls.push(`build:${req.side}`);
      return {
        transaction: await fabricatedTxBase64(req.wallet),
        fingerprint: "fp-test",
        quote: null,
      };
    },
    async submit(input) {
      calls.push("submit");
      return { signature: signedTxSignature(input.signedTransaction) };
    },
    async token(mint: string) {
      return {
        mint,
        symbol: "TEST",
        name: "Test Token",
        decimals: 6,
        priceUsd: 30,
        mcapUsd: 1_000_000,
      };
    },
    async candles() { return []; },
  };
  return { vibed, calls };
}

async function executorSetup() {
  const store = await setupStore("42");
  await store.updateFollowAutomation("42", LEADER, {
    autoCopy: true,
    copySizeUsd: 25,
  });
  const { vibed, calls } = mockVibed();
  const executor = new TradeExecutor({
    store,
    vibed,
    masterKey: MASTER_KEY,
    maxCopyUsd: 100,
    getBalancesFn: async () => ({ sol: 0.05, usdc: 500 }),
    getTokenBalanceFn: async () => 10_000_000n,
  });
  const mkAlert = async () => {
    const trade = await leaderTrade(store, "buy", 1000);
    const { alert } = await store.createAlert(
      "42",
      trade.id,
      new Date(Date.now() + 600_000),
    );
    return alert;
  };
  return { store, executor, calls, mkAlert };
}

test("executor auto gate: paused/off stops trade, alert stays pending, no Vibed calls", async () => {
  const { store, executor, calls, mkAlert } = await executorSetup();
  await store.updateUserSettings("42", { paused: true });
  const alert = await mkAlert();
  const result = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
    auto: { dailyCapUsd: 100 },
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "automation_off");
  assert.equal((await store.getAlert(alert.id))?.status, "pending");
  assert.equal(calls.length, 0);

  await store.updateUserSettings("42", { paused: false });
  await store.updateFollowAutomation("42", LEADER, { autoCopy: false });
  const alert2 = await mkAlert();
  const off = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert2.id,
    sizeUsd: 25,
    auto: { dailyCapUsd: 100 },
  });
  assert.equal(off.ok, false);
  if (!off.ok) assert.equal(off.code, "automation_off");
  assert.equal(calls.length, 0);
});

test("executor auto gate: daily cap blocks, manual tap still works after", async () => {
  const { store, executor, mkAlert } = await executorSetup();
  // $90 already auto-copied today; $25 more exceeds the $100 cap.
  const prior = await store.createTrade({
    userTelegramId: "42",
    mint: MINT,
    side: "buy",
    usdIn: 90,
    idempotencyKey: "prior-auto",
    autoKind: "auto_copy",
  });
  await store.updateTrade(prior.trade.id, { status: "confirmed" });
  const alert = await mkAlert();
  const blocked = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
    auto: { dailyCapUsd: 100 },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "cap_exceeded");
  assert.equal((await store.getAlert(alert.id))?.status, "pending");
  // Manual copy of the same alert is unaffected by the auto cap.
  const manual = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(manual.ok, true);
  if (manual.ok) assert.equal(manual.trade.autoKind, null);
});

test("executor auto success records autoKind; manual tap after cannot double-buy", async () => {
  const { store, executor, calls, mkAlert } = await executorSetup();
  const alert = await mkAlert();
  const auto = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
    auto: { dailyCapUsd: 100 },
  });
  assert.equal(auto.ok, true);
  if (auto.ok) assert.equal(auto.trade.autoKind, "auto_copy");
  const submits = calls.filter((c) => c === "submit").length;
  const manual = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  // Same alert + idempotency key: reported as already done/handled,
  // never a second submit.
  assert.equal(calls.filter((c) => c === "submit").length, submits);
  if (manual.ok) assert.equal(manual.alreadyDone, true);
  assert.equal(
    await store.sumAutoCopyUsdSince(
      "42",
      new Date(Date.now() - 60_000),
    ),
    25,
  );
});

test("executor sell: arbitrary percent + caller idempotency key collapses replays", async () => {
  const { store, executor, calls } = await executorSetup();
  const position = await openPosition(store, "42", 100);
  const input = {
    userTelegramId: "42",
    positionId: position.id,
    percent: 37,
    snapshotBaseUnits: position.tokensBaseUnits,
    autoKind: "auto_copy_sell" as const,
    idempotencyKey: "auto-copy-sell:999:42",
  };
  const first = await executor.executeSell(input);
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.trade.autoKind, "auto_copy_sell");
  const submits = calls.filter((c) => c === "submit").length;
  const replay = await executor.executeSell(input);
  assert.equal(calls.filter((c) => c === "submit").length, submits);
  if (replay.ok) assert.equal(replay.alreadyDone, true);
  // Invalid percents still rejected.
  const bad = await executor.executeSell({ ...input, percent: 0 });
  assert.equal(bad.ok, false);
});

/* ------------------------- bot UI integration ------------------------ */

import { loadConfig } from "../src/config.js";
import { createBot } from "../src/bot.js";

function makeUiBot() {
  const store = new InMemoryStore();
  const config = loadConfig({
    BOT_TOKEN: `123456789:${"A".repeat(35)}`,
    WALLET_MASTER_KEY: MASTER_KEY.toString("base64"),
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
  async function sendText(text: string) {
    const isCommand = text.startsWith("/");
    await bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: updateId,
        date: 0,
        chat,
        from,
        text,
        ...(isCommand
          ? {
              entities: [
                {
                  type: "bot_command" as const,
                  offset: 0,
                  length: text.split(" ")[0]!.length,
                },
              ],
            }
          : {}),
      },
    } as never);
  }
  async function tap(data: string) {
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId),
        from,
        chat_instance: "x",
        data,
        message: { message_id: 1, date: 0, chat },
      },
    } as never);
  }
  const texts = () =>
    calls
      .filter((c) => c.method === "sendMessage" || c.method === "editMessageText")
      .map((c) => String(c.payload.text ?? ""));
  return { store, sendText, tap, texts };
}

test("UI: Following -> Automation toggles auto-copy/sell, amount, custom, cap", async () => {
  const { store, sendText, tap, texts } = makeUiBot();
  await store.upsertUser("42", "tester");
  await store.follow("42", LEADER);
  await sendText("/following");
  assert.match(texts().join("\n"), /Automation/);
  await tap(`auto:${LEADER}`);
  assert.match(texts().join("\n"), /Auto-copy: <b>OFF<\/b>/);
  await tap(`autocopy:${LEADER}:on`);
  let follow = await store.getFollow("42", LEADER);
  assert.equal(follow?.autoCopy, true);
  assert.equal(follow?.copySizeUsd, null); // uses default amount
  assert.match(texts().join("\n"), /Auto-copy is ON/);
  await tap(`autoamt:${LEADER}:50`);
  assert.equal((await store.getFollow("42", LEADER))?.copySizeUsd, 50);
  await tap(`autocustom:${LEADER}`);
  await sendText("12.50");
  assert.equal((await store.getFollow("42", LEADER))?.copySizeUsd, 12.5);
  await tap(`autosell:${LEADER}:on`);
  follow = await store.getFollow("42", LEADER);
  assert.equal(follow?.autoCopySell, true);
  // Daily cap in Settings.
  await tap("settings:cap:250");
  assert.equal((await store.getUserSettings("42")).autoDailyCapUsd, 250);
  // Turning auto-copy back off.
  await tap(`autocopy:${LEADER}:off`);
  assert.equal((await store.getFollow("42", LEADER))?.autoCopy, false);
});

test("UI: position TP/SL/trailing set, custom, clear; other user blocked", async () => {
  const { store, sendText, tap, texts } = makeUiBot();
  await store.upsertUser("42", "tester");
  const position = await openPosition(store, "42", 100);
  await tap(`tpsl:${position.id}`);
  assert.match(texts().join("\n"), /Take profit \/ stop loss/);
  await tap(`tp:${position.id}:100`);
  await tap(`sl:${position.id}:30`);
  let current = await store.getPositionById(position.id);
  assert.equal(current?.takeProfitPct, 100);
  assert.equal(current?.stopLossPct, 30);
  await tap(`tpcustom:${position.id}`);
  await sendText("75");
  assert.equal(
    (await store.getPositionById(position.id))?.takeProfitPct,
    75,
  );
  await tap(`trailset:${position.id}:20`);
  current = await store.getPositionById(position.id);
  assert.equal(current?.trailingPct, 20);
  await tap(`autoclear:${position.id}`);
  current = await store.getPositionById(position.id);
  assert.equal(current?.takeProfitPct, null);
  assert.equal(current?.stopLossPct, null);
  assert.equal(current?.trailingPct, null);
  // Help explains automation + pause.
  await sendText("/help");
  assert.match(texts().join("\n"), /Automation — OFF by default/);
  assert.match(texts().join("\n"), /Pause stops ALL automation/);
});

test("UI: every settings change confirms; re-tap is toast-only", async () => {
  const { store, tap, texts } = makeUiBot();
  await store.upsertUser("42", "tester");
  await tap("settings:alerts:off");
  assert.match(texts().join("\n"), /<b>Alerts off<\/b>/);
  await tap("settings:alerts:on");
  assert.match(texts().join("\n"), /<b>Alerts on<\/b>/);
  await tap("settings:leaderboard-name:on");
  assert.match(texts().join("\n"), /Name on leaderboard: ON/);
  await tap("settings:pause:on");
  assert.match(texts().join("\n"), /<b>Paused<\/b>/);
  await tap("settings:pause:off");
  assert.match(texts().join("\n"), /<b>Resumed<\/b>/);
  // Cap: change confirms, re-tap sends no new message.
  await tap("settings:cap:250");
  assert.match(texts().join("\n"), /daily cap set to \$250\/day/);
  const before = texts().length;
  await tap("settings:cap:250");
  assert.equal(texts().length, before);
  // Default size re-tap: no new message.
  await tap("settings:size:50");
  assert.match(texts().join("\n"), /Default copy amount set to \$50/);
  const before2 = texts().length;
  await tap("settings:size:50");
  assert.equal(texts().length, before2);
});

test("UI: custom default amount flow, unchanged, invalid, use-default auto amount", async () => {
  const { store, sendText, tap, texts } = makeUiBot();
  await store.upsertUser("42", "tester");
  await store.follow("42", LEADER);
  await tap("settings:custom-size");
  assert.match(texts().join("\n"), /Custom default copy amount/);
  await sendText("99999"); // over MAX_COPY_USD: plain error, flow stays open
  assert.match(texts().join("\n"), /between|at most|maximum|\$100/i);
  await sendText("37");
  assert.equal((await store.getUserSettings("42")).defaultCopyUsd, 37);
  assert.match(texts().join("\n"), /Default copy amount set to \$37/);
  // Same amount again: Already, no change.
  await tap("settings:custom-size");
  await sendText("37");
  assert.match(texts().join("\n"), /Already \$37/);
  // Cancel works.
  await tap("settings:custom-size");
  await tap("settings:custom-cancel");
  assert.match(texts().join("\n"), /unchanged/);
  // Auto-copy amount: explicit then back to default.
  await tap(`autoamt:${LEADER}:50`);
  assert.equal((await store.getFollow("42", LEADER))?.copySizeUsd, 50);
  assert.match(texts().join("\n"), /Auto-copy amount set to \$50/);
  const before = texts().length;
  await tap(`autoamt:${LEADER}:50`); // re-tap: toast only
  assert.equal(texts().length, before);
  await tap(`autodefault:${LEADER}`);
  assert.equal((await store.getFollow("42", LEADER))?.copySizeUsd, null);
  assert.match(texts().join("\n"), /use your default amount \$37/);
  const before2 = texts().length;
  await tap(`autodefault:${LEADER}`);
  assert.equal(texts().length, before2);
});

test("UI: TP/SL/trailing confirmations and Already re-taps", async () => {
  const { store, tap, texts } = makeUiBot();
  await store.upsertUser("42", "tester");
  const position = await openPosition(store, "42", 100);
  await tap(`tp:${position.id}:50`);
  assert.match(texts().join("\n"), /<b>Take profit set:<\/b>/);
  let before = texts().length;
  await tap(`tp:${position.id}:50`);
  assert.equal(texts().length, before);
  await tap(`sl:${position.id}:20`);
  assert.match(texts().join("\n"), /<b>Stop loss set:<\/b>/);
  await tap(`tpslclear:${position.id}`);
  assert.match(texts().join("\n"), /Take profit \/ stop loss cleared/);
  before = texts().length;
  await tap(`tpslclear:${position.id}`);
  assert.equal(texts().length, before);
  await tap(`trailclear:${position.id}`);
  assert.equal(texts().length, before); // already cleared: toast only
});

test("UI: alert copy callback rejects amounts that aren't a size or the saved default", async () => {
  const { store, tap, texts } = makeUiBot();
  await store.upsertUser("42", "tester");
  await store.updateUserSettings("42", { defaultCopyUsd: 37 });
  const trade = await leaderTrade(store, "buy", 1000);
  const { alert } = await store.createAlert(
    "42",
    trade.id,
    new Date(Date.now() + 600_000),
  );
  await tap(`alert:copy:${alert.id}:999`);
  assert.match(texts().join("\n"), /isn't one of your sizes/);
  assert.equal((await store.getAlert(alert.id))?.status, "pending");
  // Custom default amount is accepted by validation (trading disabled
  // in this harness config, so it stops at the honest heads-up).
  await tap(`alert:copy:${alert.id}:37`);
  assert.match(texts().join("\n"), /trading isn't switched on|Copying/);
});

test("UI: share card options toggles confirm; both-off blocked with warning", async () => {
  const { store, tap, texts } = makeUiBot();
  await store.upsertUser("42", "tester");
  await tap("settings:share");
  assert.match(texts().join("\n"), /Share card options/);
  assert.match(texts().join("\n"), /Wallet address: <b>OFF<\/b>/);
  await tap("settings:share:wallet:on");
  assert.equal((await store.getUserSettings("42")).shareShowWallet, true);
  assert.match(texts().join("\n"), /Wallet on share cards: ON/);
  await tap("settings:share:profit:off");
  assert.equal((await store.getUserSettings("42")).shareShowProfitUsd, false);
  assert.match(texts().join("\n"), /\$ profit on share cards: OFF/);
  // Turning % off now would leave no headline: blocked, no change,
  // no confirmation message.
  const before = texts().length;
  await tap("settings:share:pct:off");
  assert.equal((await store.getUserSettings("42")).shareShowPct, true);
  assert.equal(texts().length, before);
  await tap("settings:share:entry:off");
  assert.equal(
    (await store.getUserSettings("42")).shareShowEntryCurrent,
    false,
  );
  assert.match(texts().join("\n"), /Entry → current on share cards: OFF/);
});
