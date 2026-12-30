import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { USDC_MINT, loadConfig } from "../src/config.js";
import { InMemoryStore } from "../src/store.js";
import { ensureWallet } from "../src/wallet.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  WithdrawExecutor,
  associatedTokenAddress,
  base58Encode,
  createAtaIdempotentInstruction,
  formatBaseUnits,
  parseAmountToBaseUnits,
  transferCheckedInstruction,
  type WithdrawRpc,
} from "../src/withdraw.js";
import { crossedThresholds, runMonitorOnce } from "../src/monitor.js";
import {
  processHeliusPayload,
  type CopyAlertMessage,
} from "../src/watcher.js";

const LEADER = "7xKzTG2F3sVnQpL8mR4dYwXbNcHeJaUo5tG9fK2mPqRs";
const TOKEN_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const MASTER_KEY = randomBytes(32);

function heliusSwap(signature: string, side: "buy" | "sell") {
  const usdcFlow = {
    userAccount: LEADER,
    tokenAccount: "ata-usdc",
    mint: USDC_MINT,
    rawTokenAmount: { tokenAmount: "2400000000", decimals: 6 },
  };
  const tokenFlow = {
    userAccount: LEADER,
    tokenAccount: "ata-token",
    mint: TOKEN_MINT,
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

async function setupUser(store: InMemoryStore, id = "1") {
  await store.upsertUser(id, "tester");
  const wallet = await ensureWallet(store, MASTER_KEY, id);
  return wallet.pubkey;
}

interface MockRpc extends WithdrawRpc {
  sent: Buffer[];
  failSendWith: Error | null;
  ataExists: boolean;
  confirmErr: unknown;
}

function mockRpc(): MockRpc {
  const rpc: MockRpc = {
    sent: [],
    failSendWith: null,
    ataExists: true,
    confirmErr: null,
    async getLatestBlockhash() {
      return {
        blockhash: new PublicKey(
          new Uint8Array(32).fill(9),
        ).toBase58() as never,
        lastValidBlockHeight: 12345n as never,
      };
    },
    async sendRawTransaction(raw: Buffer) {
      if (rpc.failSendWith) throw rpc.failSendWith;
      rpc.sent.push(raw);
      const tx = Transaction.from(raw);
      return base58Encode(tx.signature!);
    },
    async confirmTransaction() {
      return { value: { err: rpc.confirmErr } };
    },
    async accountExists() {
      return rpc.ataExists;
    },
  };
  return rpc;
}

function makeWithdrawer(
  store: InMemoryStore,
  rpc: MockRpc,
  balances = { sol: 0.5, usdc: 100 },
  maxPerHour = 5,
) {
  return new WithdrawExecutor({
    store,
    masterKey: MASTER_KEY,
    maxPerHour,
    rpc,
    getBalancesFn: async () => balances,
  });
}

/* ------------------------- Pure helpers ------------------------------ */

test("amount parsing is exact string math, rejects junk", () => {
  assert.equal(parseAmountToBaseUnits("25", 6), 25_000_000n);
  assert.equal(parseAmountToBaseUnits("25.5", 6), 25_500_000n);
  assert.equal(parseAmountToBaseUnits("$0.02", 9), 20_000_000n);
  assert.equal(parseAmountToBaseUnits("1,000.25", 6), 1_000_250_000n);
  assert.equal(parseAmountToBaseUnits("0", 6), null);
  assert.equal(parseAmountToBaseUnits("-5", 6), null);
  assert.equal(parseAmountToBaseUnits("abc", 6), null);
  assert.equal(parseAmountToBaseUnits("1.1234567", 6), null); // too many dp
  assert.equal(parseAmountToBaseUnits("", 6), null);
  assert.equal(formatBaseUnits(25_500_000n, 6), "25.5");
  assert.equal(formatBaseUnits(1_000_000n, 9), "0.001");
});

test("base58 encode matches known vectors", () => {
  assert.equal(
    base58Encode(new TextEncoder().encode("hello world")),
    "StV1DL6CwTryKyV",
  );
  assert.equal(base58Encode(new Uint8Array([0, 0, 1])), "112");
  assert.equal(base58Encode(new Uint8Array(32)), "1".repeat(32));
});

test("SPL instruction layouts are byte-exact", async () => {
  const owner = (await Keypair.generate()).publicKey;
  const mint = new PublicKey(USDC_MINT);
  const ata = await associatedTokenAddress(owner, mint);
  const [expected] = await PublicKey.findProgramAddress(
    [owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  assert.equal(ata.toBase58(), expected.toBase58());

  const create = createAtaIdempotentInstruction({
    payer: owner,
    ata,
    owner,
    mint,
  });
  assert.equal(
    create.programId.toBase58(),
    ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  );
  assert.deepEqual([...create.data], [1]);
  assert.equal(create.keys.length, 6);
  assert.equal(create.keys[0]!.isSigner, true);

  const transfer = transferCheckedInstruction({
    source: ata,
    mint,
    destination: ata,
    authority: owner,
    amountBaseUnits: 25_000_000n,
    decimals: 6,
  });
  assert.equal(transfer.programId.toBase58(), TOKEN_PROGRAM_ID.toBase58());
  assert.equal(transfer.data[0], 12);
  assert.equal(Buffer.from(transfer.data).readBigUInt64LE(1), 25_000_000n);
  assert.equal(transfer.data[9], 6);
  assert.equal(transfer.keys.length, 4);
});

test("config parses v0.4 env vars and rejects junk", () => {
  const base = {
    BOT_TOKEN: "123456789:AAfake-token-for-tests-only-1234",
    WALLET_MASTER_KEY: Buffer.alloc(32, 1).toString("base64"),
  };
  const cfg = loadConfig({
    ...base,
    POSITION_CHECK_SECONDS: "30",
    DEPOSIT_WATCH: "off",
    WITHDRAW_MAX_PER_HOUR: "3",
  });
  assert.equal(cfg.positionCheckSeconds, 30);
  assert.equal(cfg.depositWatch, false);
  assert.equal(cfg.withdrawMaxPerHour, 3);
  const defaults = loadConfig(base);
  assert.equal(defaults.positionCheckSeconds, 60);
  assert.equal(defaults.depositWatch, true);
  assert.equal(defaults.withdrawMaxPerHour, 5);
  assert.throws(() => loadConfig({ ...base, DEPOSIT_WATCH: "maybe" }));
  assert.throws(() => loadConfig({ ...base, POSITION_CHECK_SECONDS: "5" }));
});

/* --------------------------- Withdrawals ----------------------------- */

test("USDC withdraw creates dest ATA when missing, confirms, audits", async () => {
  const store = new InMemoryStore();
  await setupUser(store);
  const dest = (await Keypair.generate()).publicKey.toBase58();
  const rpc = mockRpc();
  rpc.ataExists = false;
  const withdrawer = makeWithdrawer(store, rpc);

  const result = await withdrawer.execute({
    userTelegramId: "1",
    asset: "USDC",
    amountBaseUnits: 25_000_000n,
    destination: dest,
    intentId: "intent-1",
  });
  assert.equal(result.ok, true);
  assert.equal(rpc.sent.length, 1);
  const tx = Transaction.from(rpc.sent[0]!);
  assert.equal(tx.instructions.length, 2); // create ATA + transferChecked
  assert.equal(
    tx.instructions[0]!.programId.toBase58(),
    ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  );
  assert.equal(
    tx.instructions[1]!.programId.toBase58(),
    TOKEN_PROGRAM_ID.toBase58(),
  );
  const events = await store.listEvents("1");
  assert.equal(events[0]!.kind, "withdrawal_confirmed");
});

test("double-tap confirm sends exactly once, repeat reports done", async () => {
  const store = new InMemoryStore();
  await setupUser(store);
  const dest = (await Keypair.generate()).publicKey.toBase58();
  const rpc = mockRpc();
  const withdrawer = makeWithdrawer(store, rpc);
  const input = {
    userTelegramId: "1",
    asset: "SOL" as const,
    amountBaseUnits: 100_000_000n,
    destination: dest,
    intentId: "intent-dbl",
  };
  const [a, b] = await Promise.all([
    withdrawer.execute(input),
    withdrawer.execute(input),
  ]);
  assert.equal(a.ok && b.ok, true);
  assert.equal(rpc.sent.length, 1);
  const again = await withdrawer.execute(input);
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.alreadyDone, true);
  assert.equal(rpc.sent.length, 1);
});

test("withdraw prechecks: own wallet, invalid address, insufficient", async () => {
  const store = new InMemoryStore();
  const pubkey = await setupUser(store);
  const rpc = mockRpc();
  const withdrawer = makeWithdrawer(store, rpc, { sol: 0.05, usdc: 10 });

  const own = await withdrawer.execute({
    userTelegramId: "1",
    asset: "USDC",
    amountBaseUnits: 1_000_000n,
    destination: pubkey,
    intentId: "i-own",
  });
  assert.equal(own.ok, false);
  const invalid = await withdrawer.execute({
    userTelegramId: "1",
    asset: "USDC",
    amountBaseUnits: 1_000_000n,
    destination: "not-an-address",
    intentId: "i-inv",
  });
  assert.equal(invalid.ok, false);
  const dest = (await Keypair.generate()).publicKey.toBase58();
  const poor = await withdrawer.execute({
    userTelegramId: "1",
    asset: "USDC",
    amountBaseUnits: 50_000_000n,
    destination: dest,
    intentId: "i-poor",
  });
  assert.equal(poor.ok, false);
  if (!poor.ok) assert.match(poor.reason, /Not enough USDC/);
  assert.equal(rpc.sent.length, 0);
});

test("withdraw rate limit blocks new intents over the cap", async () => {
  const store = new InMemoryStore();
  await setupUser(store);
  const dest = (await Keypair.generate()).publicKey.toBase58();
  const rpc = mockRpc();
  const withdrawer = makeWithdrawer(store, rpc, { sol: 1, usdc: 100 }, 2);
  for (const intentId of ["r1", "r2"]) {
    const r = await withdrawer.execute({
      userTelegramId: "1",
      asset: "USDC",
      amountBaseUnits: 1_000_000n,
      destination: dest,
      intentId,
    });
    assert.equal(r.ok, true);
  }
  const blocked = await withdrawer.execute({
    userTelegramId: "1",
    asset: "USDC",
    amountBaseUnits: 1_000_000n,
    destination: dest,
    intentId: "r3",
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "rate_limited");
  assert.equal(rpc.sent.length, 2);
});

test("simulation failure is retryable; unknown outcome never resends", async () => {
  const store = new InMemoryStore();
  await setupUser(store);
  const dest = (await Keypair.generate()).publicKey.toBase58();
  const rpc = mockRpc();
  const withdrawer = makeWithdrawer(store, rpc);
  const input = {
    userTelegramId: "1",
    asset: "USDC" as const,
    amountBaseUnits: 5_000_000n,
    destination: dest,
    intentId: "i-retry",
  };
  rpc.failSendWith = new Error("Transaction simulation failed: custom error");
  const failed = await withdrawer.execute(input);
  assert.equal(failed.ok, false);
  rpc.failSendWith = null;
  const retried = await withdrawer.execute(input);
  assert.equal(retried.ok, true);
  assert.equal(rpc.sent.length, 1);

  rpc.failSendWith = new Error("socket hang up");
  const unknown = await withdrawer.execute({ ...input, intentId: "i-unk" });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, "unknown_outcome");
  rpc.failSendWith = null;
  const again = await withdrawer.execute({ ...input, intentId: "i-unk" });
  assert.equal(again.ok, false);
  assert.equal(rpc.sent.length, 1); // never resent
});

/* --------------------- Settings / fan-out respect -------------------- */

test("settings persist and paused/alerts-off users get no copy alerts", async () => {
  const store = new InMemoryStore();
  await setupUser(store, "1");
  await setupUser(store, "2");
  await setupUser(store, "3");
  for (const id of ["1", "2", "3"]) await store.follow(id, LEADER);
  await store.updateUserSettings("2", { paused: true });
  await store.updateUserSettings("3", { alertsEnabled: false });
  assert.equal((await store.getUserSettings("2")).paused, true);
  assert.equal((await store.getUserSettings("1")).defaultCopyUsd, 25);
  await store.updateUserSettings("1", { defaultCopyUsd: 50 });
  assert.equal((await store.getUserSettings("1")).defaultCopyUsd, 50);

  const sent: Array<{ userId: string; message: CopyAlertMessage }> = [];
  const summary = await processHeliusPayload([heliusSwap("sig-set", "buy")], {
    store,
    minLeaderBuyUsd: 200,
    sendAlert: async (userId, message) => {
      sent.push({ userId, message });
    },
  });
  assert.equal(summary.alertsSent, 1);
  assert.equal(sent[0]!.userId, "1");
  assert.equal(sent[0]!.message.buttons[0]!.label, "🟢 Copy $50 ⭐");
});

test("copy-sell alert: holders only, deduped, respects pause", async () => {
  const store = new InMemoryStore();
  await setupUser(store, "1");
  await setupUser(store, "2");
  await store.follow("1", LEADER);
  await store.follow("2", LEADER);
  // User 1 holds the mint, user 2 doesn't.
  await store.applyConfirmedBuy({
    userTelegramId: "1",
    mint: TOKEN_MINT,
    tokenSymbol: "TEST",
    tokenDecimals: 5,
    tokensBaseUnits: "1000000",
    costUsd: 25,
  });

  const sent: Array<{ userId: string; message: CopyAlertMessage }> = [];
  const deps = {
    store,
    minLeaderBuyUsd: 200,
    sendAlert: async (userId: string, message: CopyAlertMessage) => {
      sent.push({ userId, message });
    },
  };
  const first = await processHeliusPayload([heliusSwap("sig-sell1", "sell")], deps);
  assert.equal(first.copySellAlertsSent, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.userId, "1");
  assert.deepEqual(
    sent[0]!.message.buttons.map((b) => b.label),
    ["🔴 Sell all", "🔴 Sell half", "✋ Hold"],
  );
  // Replay: deduped by tx signature, no second alert.
  const replay = await processHeliusPayload([heliusSwap("sig-sell1", "sell")], deps);
  assert.equal(replay.copySellAlertsSent, 0);
  assert.equal(sent.length, 1);
});

/* ------------------------------ Monitor ------------------------------ */

test("crossedThresholds is once-only aware", () => {
  assert.deepEqual(crossedThresholds(60, []), [50]);
  assert.deepEqual(crossedThresholds(150, [50]), [100]);
  assert.deepEqual(crossedThresholds(-45, []), [-30]);
  assert.deepEqual(crossedThresholds(10, []), []);
  assert.deepEqual(crossedThresholds(200, [50, 100]), []);
});

test("PnL alerts fire once per threshold, paused users skipped", async () => {
  const store = new InMemoryStore();
  await setupUser(store, "1");
  await setupUser(store, "2");
  for (const id of ["1", "2"]) {
    await store.applyConfirmedBuy({
      userTelegramId: id,
      mint: TOKEN_MINT,
      tokenSymbol: "TEST",
      tokenDecimals: 6,
      tokensBaseUnits: "1000000", // 1 token
      costUsd: 10,
    });
  }
  await store.updateUserSettings("2", { paused: true });

  const sent: Array<{ userId: string; message: CopyAlertMessage }> = [];
  let price = 16; // +60%
  const deps = {
    store,
    sendAlert: async (userId: string, message: CopyAlertMessage) => {
      sent.push({ userId, message });
    },
    priceUsd: async () => price,
    getBalancesFn: async () => ({ sol: 0, usdc: 0 }),
    depositWatch: false,
  };
  const first = await runMonitorOnce(deps);
  assert.equal(first.pnlAlertsSent, 1); // only user 1
  assert.match(sent[0]!.message.text, /up \+60\.0%/);
  // Same price again: no repeat.
  const second = await runMonitorOnce(deps);
  assert.equal(second.pnlAlertsSent, 0);
  // Price doubles past +100%: fires the next threshold once.
  price = 25;
  const third = await runMonitorOnce(deps);
  assert.equal(third.pnlAlertsSent, 1);
  assert.match(sent[1]!.message.text, /crossed \+100%/);
});

test("deposit detection: seed silent, increase notifies once, decrease silent", async () => {
  const store = new InMemoryStore();
  await setupUser(store, "1");
  const sent: Array<{ userId: string; message: CopyAlertMessage }> = [];
  let balances = { sol: 0.05, usdc: 50 };
  const deps = {
    store,
    sendAlert: async (userId: string, message: CopyAlertMessage) => {
      sent.push({ userId, message });
    },
    priceUsd: async () => null,
    getBalancesFn: async () => balances,
    depositWatch: true,
  };
  const seed = await runMonitorOnce(deps);
  assert.equal(seed.depositAlertsSent, 0); // first observation seeds
  balances = { sol: 0.05, usdc: 75 };
  const gain = await runMonitorOnce(deps);
  assert.equal(gain.depositAlertsSent, 1);
  assert.match(sent[0]!.message.text, /Deposit received/);
  assert.match(sent[0]!.message.text, /Received: <b>\$25\.00 USDC<\/b>/);
  const repeat = await runMonitorOnce(deps);
  assert.equal(repeat.depositAlertsSent, 0);
  balances = { sol: 0.04, usdc: 10 }; // spent/withdrew: silent
  const drop = await runMonitorOnce(deps);
  assert.equal(drop.depositAlertsSent, 0);
  assert.equal(sent.length, 1);
});

test("audit events record settings, export and withdrawal kinds", async () => {
  const store = new InMemoryStore();
  await setupUser(store, "1");
  await store.recordEvent("1", "key_exported", { pubkey: "x" });
  await store.recordEvent("1", "settings_changed", { paused: true });
  const events = await store.listEvents("1");
  assert.deepEqual(
    events.map((e) => e.kind).sort(),
    ["key_exported", "settings_changed"],
  );
});
