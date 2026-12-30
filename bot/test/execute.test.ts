import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { InMemoryStore } from "../src/store.js";
import { ensureWallet, type Balances } from "../src/wallet.js";
import { signedTxSignature, TradeExecutor } from "../src/execute.js";
import {
  createVibedClient,
  plainVibedMessage,
  VibedError,
  type TradeRequest,
  type VibedClient,
} from "../src/vibed.js";
import { loadConfig } from "../src/config.js";

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"; // any valid mint-shaped address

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

interface MockVibed extends VibedClient {
  calls: string[];
  submittedSignedTx: string | null;
  failQuoteWith: Error | null;
}

function mockVibed(): MockVibed {
  const mock: MockVibed = {
    calls: [],
    submittedSignedTx: null,
    failQuoteWith: null,
    async quote(req: TradeRequest) {
      mock.calls.push(`quote:${req.side}`);
      if (mock.failQuoteWith) throw mock.failQuoteWith;
      return req.side === "buy"
        ? {
            amountIn: String(req.usd * 1_000_000),
            amountOut: "1000000", // 1 token, 6 decimals
            minAmountOut: "990000",
            feeOut: "175000", // $0.175
            partnerFee: "125000",
            route: null,
          }
        : {
            amountIn: req.amount,
            amountOut: "20000000", // $20 proceeds
            minAmountOut: "19800000",
            feeOut: "140000",
            partnerFee: "100000",
            route: null,
          };
    },
    async build(req: TradeRequest) {
      mock.calls.push(`build:${req.side}`);
      return {
        transaction: await fabricatedTxBase64(req.wallet),
        fingerprint: "fp-test",
        quote: null,
      };
    },
    async submit(input) {
      mock.calls.push("submit");
      mock.submittedSignedTx = input.signedTransaction;
      return { signature: signedTxSignature(input.signedTransaction) };
    },
    async token(mint: string) {
      return {
        mint,
        symbol: "TEST", name: "Test Token",
        decimals: 6,
        priceUsd: 30,
        mcapUsd: 1_000_000,
      };
    },
    async candles() { return []; },
  };
  return mock;
}

async function setup(balances: Balances = { sol: 0.05, usdc: 100 }) {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("42", "emmanuel");
  const masterKey = randomBytes(32);
  const wallet = await ensureWallet(store, masterKey, "42");
  const { trade: leaderTrade } = await store.recordLeaderTrade({
    leaderWallet: "7xKzTG4xJ5QhBqJ8vN2mP3rS6tU9wXyZ1aB2cD3eF4gH",
    mint: MINT,
    side: "buy",
    usd: 2400,
    txSignature: `sig-${randomBytes(8).toString("hex")}`,
    occurredAt: new Date(),
  });
  const { alert } = await store.createAlert(
    "42",
    leaderTrade.id,
    new Date(Date.now() + 20 * 60_000),
  );
  const vibed = mockVibed();
  const balanceState = { ...balances };
  const executor = new TradeExecutor({
    store,
    vibed,
    masterKey,
    maxCopyUsd: 100,
    getBalancesFn: async () => ({ ...balanceState }),
  });
  return { store, wallet, alert, vibed, executor, balanceState, masterKey };
}

test("copy buy happy path: quote/build/sign/submit, position + trade recorded", async () => {
  const { store, alert, vibed, executor } = await setup();
  const result = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.usd, 25);
  assert.equal(result.feeUsd, 0.175);
  assert.equal(result.symbol, "TEST");
  assert.deepEqual(vibed.calls, ["quote:buy", "build:buy", "submit"]);
  // Submitted transaction really was signed by the user's wallet key.
  const signed = VersionedTransaction.deserialize(
    Buffer.from(vibed.submittedSignedTx!, "base64"),
  );
  assert.ok(signed.signatures[0]!.some((b) => b !== 0));
  // Position: guaranteed-minimum tokens recorded (990000, not the
  // optimistic 1000000 quote); cost = amountIn actually spent ($25,
  // fee already inside the quote).
  assert.equal(result.position.tokensBaseUnits, "990000");
  assert.equal(result.position.costUsd, 25);
  assert.equal(result.trade.status, "confirmed");
  assert.equal((await store.listOpenPositions("42")).length, 1);
});

test("double-tap copy collapses to one execution (concurrent + sequential)", async () => {
  const { alert, vibed, executor } = await setup();
  const [a, b] = await Promise.all([
    executor.executeCopy({ userTelegramId: "42", alertId: alert.id, sizeUsd: 25 }),
    executor.executeCopy({ userTelegramId: "42", alertId: alert.id, sizeUsd: 25 }),
  ]);
  assert.equal(a.ok && b.ok, true);
  assert.equal(vibed.calls.filter((c) => c === "submit").length, 1);
  const again = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.alreadyDone, true);
  assert.equal(vibed.calls.filter((c) => c === "submit").length, 1);
});

test("insufficient USDC / SOL prechecks: no API calls, alert retryable", async () => {
  const { alert, vibed, executor, balanceState } = await setup({
    sol: 0.05,
    usdc: 10,
  });
  const poor = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(poor.ok, false);
  if (!poor.ok) assert.match(poor.reason, /Not enough USDC/);
  assert.equal(vibed.calls.length, 0);

  balanceState.usdc = 100;
  balanceState.sol = 0.001;
  const noSol = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(noSol.ok, false);
  if (!noSol.ok) assert.match(noSol.reason, /SOL for network fees/);
  assert.equal(vibed.calls.length, 0);

  // Alert was released both times, so a funded retry succeeds.
  balanceState.sol = 0.05;
  const retry = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(retry.ok, true);
});

test("API error maps to plain words, trade failed, alert retryable", async () => {
  const { store, alert, vibed, executor } = await setup();
  vibed.failQuoteWith = new VibedError(
    plainVibedMessage("insufficient liquidity for route", 400),
    400,
  );
  const result = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /liquidity/);
  const trades = await store.listTrades("42");
  assert.equal(trades[0]?.status, "failed");
  assert.equal((await store.getAlert(alert.id))?.status, "pending");
  assert.equal((await store.listOpenPositions("42")).length, 0);
});

test("trading disabled without Vibed key: honest refusal, alert untouched", async () => {
  const { store, alert, masterKey } = await setup();
  const executor = new TradeExecutor({
    store,
    vibed: null,
    masterKey,
    maxCopyUsd: 100,
    getBalancesFn: async () => ({ sol: 1, usdc: 100 }),
  });
  assert.equal(executor.enabled, false);
  const result = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /isn't switched on yet/);
  assert.equal((await store.getAlert(alert.id))?.status, "pending");
});

test("sell 50% math + realized PnL, double-tap safe, sell-all closes", async () => {
  const { store, alert, vibed, executor } = await setup();
  const buy = await executor.executeCopy({
    userTelegramId: "42",
    alertId: alert.id,
    sizeUsd: 25,
  });
  assert.equal(buy.ok, true);
  if (!buy.ok) return;
  const position = buy.position;

  const sell = await executor.executeSell({
    userTelegramId: "42",
    positionId: position.id,
    percent: 50,
    snapshotBaseUnits: position.tokensBaseUnits,
  });
  assert.equal(sell.ok, true);
  if (!sell.ok) return;
  assert.equal(sell.usd, 20); // proceeds
  // Cost basis removed = 25 / 2 = 12.5; realized = 20 - 12.5.
  assert.ok(Math.abs((sell.realizedPnlUsd ?? 0) - 7.5) < 1e-9);
  assert.equal(sell.position.tokensBaseUnits, "495000");
  assert.ok(Math.abs(sell.position.costUsd - 12.5) < 1e-9);
  assert.equal(sell.position.status, "open");

  // Same button again: position version moved, so the stale button is
  // refused by the snapshot guard — crucially, no second submit.
  const submitsBefore = vibed.calls.filter((c) => c === "submit").length;
  const again = await executor.executeSell({
    userTelegramId: "42",
    positionId: position.id,
    percent: 50,
    snapshotBaseUnits: position.tokensBaseUnits,
  });
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.code, "already_handled");
  assert.equal(
    vibed.calls.filter((c) => c === "submit").length,
    submitsBefore,
  );

  // Sell the rest with the fresh snapshot: position closes.
  const remaining = (await store.listOpenPositions("42"))[0]!;
  const sellAll = await executor.executeSell({
    userTelegramId: "42",
    positionId: remaining.id,
    percent: 100,
    snapshotBaseUnits: remaining.tokensBaseUnits,
  });
  assert.equal(sellAll.ok, true);
  if (sellAll.ok) {
    assert.equal(sellAll.position.status, "closed");
    assert.equal(sellAll.position.tokensBaseUnits, "0");
  }
  assert.equal((await store.listOpenPositions("42")).length, 0);
});

test("vibed client: quote parsing, auth header, error mapping (mocked fetch)", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const okFetch = (async (url: string, init: RequestInit) => {
    seen.push({
      url: String(url),
      headers: init.headers as Record<string, string>,
    });
    return new Response(
      JSON.stringify({
        quote: {
          amountIn: "25000000",
          amountOut: "1000000",
          minAmountOut: "990000",
          feeOut: "175000",
          partnerFee: "125000",
          route: ["raydium"],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const client = createVibedClient({
    key: "pk_term_test",
    baseUrl: "https://example.invalid/api/v1/terminal",
    fetchImpl: okFetch,
  });
  const quote = await client.quote({
    wallet: "w",
    mint: MINT,
    side: "buy",
    usd: 25,
  });
  assert.equal(quote.amountOut, "1000000");
  assert.equal(quote.feeOut, "175000");
  assert.equal(seen[0]?.headers["x-vibed-key"], "pk_term_test");
  assert.match(seen[0]!.url, /\/quote$/);

  const errFetch = (async () =>
    new Response(
      JSON.stringify({ error: { message: "insufficient SOL for fees" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  const errClient = createVibedClient({
    key: "pk_term_test",
    baseUrl: "https://example.invalid",
    fetchImpl: errFetch,
  });
  await assert.rejects(
    errClient.quote({ wallet: "w", mint: MINT, side: "buy", usd: 25 }),
    (err: unknown) =>
      err instanceof VibedError && /enough SOL/.test(err.message),
  );
});

test("config: vibed env vars parse, defaults sane", () => {
  const base = {
    BOT_TOKEN: "123456789:AAfake-token-for-tests-only-1234",
    WALLET_MASTER_KEY: Buffer.alloc(32, 1).toString("base64"),
  };
  const defaults = loadConfig({ ...base });
  assert.equal(defaults.vibedTerminalKey, undefined);
  assert.equal(defaults.maxCopyUsd, 100);
  assert.match(defaults.vibedTerminalBaseUrl, /vibed\.cards/);
  const withKey = loadConfig({
    ...base,
    VIBED_TERMINAL_KEY: "pk_term_abc",
    MAX_COPY_USD: "50",
  });
  assert.equal(withKey.vibedTerminalKey, "pk_term_abc");
  assert.equal(withKey.maxCopyUsd, 50);
  assert.throws(() => loadConfig({ ...base, MAX_COPY_USD: "0" }));
});
