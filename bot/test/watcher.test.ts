import { test } from "node:test";
import assert from "node:assert/strict";
import { USDC_MINT } from "../src/config.js";
import { parseDexScreenerResponse } from "../src/dexscreener.js";
import { InMemoryStore } from "../src/store.js";
import {
  USDT_MINT,
  parseHeliusSwaps,
  processHeliusPayload,
  verifyWebhookSecret,
  type CopyAlertMessage,
} from "../src/watcher.js";

const LEADER = "7xKzTG2F3sVnQpL8mR4dYwXbNcHeJaUo5tG9fK2mPqRs";
const TOKEN_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function heliusBuy(signature: string, usdcAmount: number) {
  return {
    signature,
    timestamp: Math.floor(Date.now() / 1000),
    type: "SWAP",
    feePayer: LEADER,
    events: {
      swap: {
        tokenInputs: [
          {
            userAccount: LEADER,
            tokenAccount: "ata-usdc",
            mint: USDC_MINT,
            rawTokenAmount: {
              tokenAmount: String(Math.round(usdcAmount * 1e6)),
              decimals: 6,
            },
          },
        ],
        tokenOutputs: [
          {
            userAccount: LEADER,
            tokenAccount: "ata-token",
            mint: TOKEN_MINT,
            rawTokenAmount: { tokenAmount: "5000000000", decimals: 5 },
          },
        ],
      },
    },
  };
}

function heliusSell(signature: string, usdcAmount: number) {
  const buy = heliusBuy(signature, usdcAmount);
  const swap = buy.events.swap;
  return {
    ...buy,
    events: {
      swap: {
        tokenInputs: swap.tokenOutputs,
        tokenOutputs: swap.tokenInputs,
      },
    },
  };
}

test("parses a USDC buy", () => {
  const [trade] = parseHeliusSwaps([heliusBuy("sig-buy", 2400)]);
  assert.ok(trade);
  assert.equal(trade.leaderWallet, LEADER);
  assert.equal(trade.mint, TOKEN_MINT);
  assert.equal(trade.side, "buy");
  assert.equal(trade.usd, 2400);
  assert.equal(trade.txSignature, "sig-buy");
});

test("parses a sell back to USDC", () => {
  const [trade] = parseHeliusSwaps([heliusSell("sig-sell", 3100)]);
  assert.ok(trade);
  assert.equal(trade.side, "sell");
  assert.equal(trade.mint, TOKEN_MINT);
  assert.equal(trade.usd, 3100);
});

test("parses a SOL-denominated buy with usd unknown", () => {
  const payload = [
    {
      signature: "sig-sol-buy",
      timestamp: Math.floor(Date.now() / 1000),
      type: "SWAP",
      feePayer: LEADER,
      events: {
        swap: {
          nativeInput: { account: LEADER, amount: "10000000000" }, // 10 SOL
          tokenInputs: [],
          tokenOutputs: [
            {
              userAccount: LEADER,
              mint: TOKEN_MINT,
              rawTokenAmount: { tokenAmount: "1000000", decimals: 5 },
            },
          ],
        },
      },
    },
  ];
  const [trade] = parseHeliusSwaps(payload);
  assert.ok(trade);
  assert.equal(trade.side, "buy");
  assert.equal(trade.usd, null);
  assert.equal(trade.quoteAmount, 10);
});

test("stablecoin-to-stablecoin swaps are ignored", () => {
  const payload = [
    {
      signature: "sig-stable",
      timestamp: Math.floor(Date.now() / 1000),
      type: "SWAP",
      feePayer: LEADER,
      events: {
        swap: {
          tokenInputs: [
            {
              userAccount: LEADER,
              mint: USDC_MINT,
              rawTokenAmount: { tokenAmount: "1000000000", decimals: 6 },
            },
          ],
          tokenOutputs: [
            {
              userAccount: LEADER,
              mint: USDT_MINT,
              rawTokenAmount: { tokenAmount: "1000000000", decimals: 6 },
            },
          ],
        },
      },
    },
  ];
  assert.deepEqual(parseHeliusSwaps(payload), []);
});

test("malformed payloads never crash and yield nothing", () => {
  assert.deepEqual(parseHeliusSwaps(null), []);
  assert.deepEqual(parseHeliusSwaps("junk"), []);
  assert.deepEqual(
    parseHeliusSwaps([null, 42, {}, { signature: 123 }, { signature: "x", type: "TRANSFER" }]),
    [],
  );
});

test("webhook secret verification", () => {
  assert.equal(verifyWebhookSecret("s3cret", "s3cret"), true);
  assert.equal(verifyWebhookSecret("wrong", "s3cret"), false);
  assert.equal(verifyWebhookSecret(undefined, "s3cret"), false);
  assert.equal(verifyWebhookSecret("s3cret", undefined), false);
  assert.equal(verifyWebhookSecret("", ""), false);
});

test("dexscreener parsing picks the deepest Solana pool", () => {
  const info = parseDexScreenerResponse(
    {
      pairs: [
        {
          chainId: "solana",
          baseToken: { address: TOKEN_MINT, symbol: "TEST", name: "Test" },
          priceUsd: "0.001",
          liquidity: { usd: 5_000 },
          marketCap: 90_000,
        },
        {
          chainId: "solana",
          baseToken: { address: TOKEN_MINT, symbol: "TEST", name: "Test" },
          priceUsd: "0.0012",
          liquidity: { usd: 62_000 },
          marketCap: 108_000,
        },
        {
          chainId: "ethereum",
          baseToken: { address: TOKEN_MINT, symbol: "FAKE" },
          liquidity: { usd: 999_999 },
        },
      ],
    },
    TOKEN_MINT,
  );
  assert.ok(info);
  assert.equal(info.symbol, "TEST");
  assert.equal(info.liquidityUsd, 62_000);
  assert.equal(info.marketCapUsd, 108_000);
  assert.equal(parseDexScreenerResponse({ pairs: [] }, TOKEN_MINT), null);
  assert.equal(parseDexScreenerResponse(null, TOKEN_MINT), null);
});

async function setupStore() {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("1", "emmanuel");
  await store.upsertUser("2", "tester");
  return store;
}

test("follow/unfollow store flow is idempotent", async () => {
  const store = await setupStore();
  assert.deepEqual(await store.follow("1", LEADER), { created: true });
  assert.deepEqual(await store.follow("1", LEADER), { created: false });
  assert.equal(await store.isFollowing("1", LEADER), true);
  assert.equal((await store.listFollows("1")).length, 1);
  assert.deepEqual(await store.listFollowers(LEADER), ["1"]);
  assert.deepEqual(await store.listFollowedLeaderWallets(), [LEADER]);
  assert.equal(await store.unfollow("1", LEADER), true);
  assert.equal(await store.unfollow("1", LEADER), false);
  assert.equal((await store.listFollows("1")).length, 0);
});

test("fan-out: alert sent once, replay deduped, filters apply", async () => {
  const store = await setupStore();
  await store.follow("1", LEADER);
  await store.follow("2", LEADER);

  const sent: Array<{ userId: string; message: CopyAlertMessage }> = [];
  const deps = {
    store,
    minLeaderBuyUsd: 200,
    sendAlert: async (userId: string, message: CopyAlertMessage) => {
      sent.push({ userId, message });
    },
    enrichToken: async (mint: string) => ({
      mint,
      symbol: "TEST",
      name: "Test",
      priceUsd: 0.0012,
      liquidityUsd: 62_000,
      marketCapUsd: 108_000, priceChange24hPct: 12.5,
      pairCreatedAtMs: null, volume24hUsd: null,
    }),
  };

  const first = await processHeliusPayload([heliusBuy("sig-1", 2400)], deps);
  assert.equal(first.recorded, 1);
  assert.equal(first.alertsSent, 2);
  assert.equal(sent.length, 2);
  assert.match(sent[0]!.message.text, /\$2,400/);
  assert.match(sent[0]!.message.text, /\$TEST/);
  assert.deepEqual(
    sent[0]!.message.buttons.map((b) => b.label),
    ["🟢 Copy $25 ⭐", "🟢 Copy $10", "🟢 Copy $50", "⏭ Skip"] // default size leads,
  );

  // Helius replay of the same tx: no new trade, no new alerts.
  const replay = await processHeliusPayload([heliusBuy("sig-1", 2400)], deps);
  assert.equal(replay.duplicates, 1);
  assert.equal(replay.alertsSent, 0);
  assert.equal(sent.length, 2);

  // Below min buy size: recorded, filtered, no alert.
  const small = await processHeliusPayload([heliusBuy("sig-2", 50)], deps);
  assert.equal(small.recorded, 1);
  assert.equal(small.filtered, 1);
  assert.equal(small.alertsSent, 0);

  // Sell: recorded, no copy alert (copy-sell comes with positions).
  const sell = await processHeliusPayload([heliusSell("sig-3", 3100)], deps);
  assert.equal(sell.recorded, 1);
  assert.equal(sell.alertsSent, 0);

  // Low-liquidity token: filtered before alerting.
  const lowLiq = await processHeliusPayload([heliusBuy("sig-4", 5000)], {
    ...deps,
    enrichToken: async (mint: string) => ({
      mint,
      symbol: "RUG",
      name: "Rug",
      priceUsd: 0.1,
      liquidityUsd: 900,
      marketCapUsd: 20_000, priceChange24hPct: null,
      pairCreatedAtMs: null, volume24hUsd: null,
    }),
  });
  assert.equal(lowLiq.alertsSent, 0);
  assert.equal(lowLiq.filtered, 1);
});

test("unfollowed leaders are ignored entirely", async () => {
  const store = await setupStore();
  const summary = await processHeliusPayload([heliusBuy("sig-x", 2400)], {
    store,
    minLeaderBuyUsd: 200,
    sendAlert: async () => {
      throw new Error("must not send");
    },
  });
  assert.equal(summary.recorded, 0);
  assert.equal(summary.filtered, 1);
  assert.equal(summary.alertsSent, 0);
});

test("alert copy intent: expiry, double-tap and skip handling", async () => {
  const store = await setupStore();
  await store.follow("1", LEADER);
  const { trade } = await store.recordLeaderTrade({
    leaderWallet: LEADER,
    mint: TOKEN_MINT,
    side: "buy",
    usd: 2400,
    txSignature: "sig-intent",
    occurredAt: new Date(),
  });
  const future = new Date(Date.now() + 20 * 60 * 1000);
  const { alert, created } = await store.createAlert("1", trade.id, future);
  assert.equal(created, true);
  // Idempotent creation.
  const again = await store.createAlert("1", trade.id, future);
  assert.equal(again.created, false);
  assert.equal(again.alert.id, alert.id);

  assert.equal(await store.recordCopyIntent(alert.id, "1", 25), "recorded");
  assert.equal(
    await store.recordCopyIntent(alert.id, "1", 25),
    "already_handled",
  );
  assert.equal(await store.skipAlert(alert.id, "1"), "already_handled");
  assert.equal((await store.getAlert(alert.id))?.copySizeUsd, 25);

  // Expired alert cannot record intent.
  const { trade: trade2 } = await store.recordLeaderTrade({
    leaderWallet: LEADER,
    mint: TOKEN_MINT,
    side: "buy",
    usd: 2400,
    txSignature: "sig-intent-2",
    occurredAt: new Date(),
  });
  const past = new Date(Date.now() - 1000);
  const { alert: expired } = await store.createAlert("1", trade2.id, past);
  assert.equal(await store.recordCopyIntent(expired.id, "1", 10), "expired");
  assert.equal((await store.getAlert(expired.id))?.status, "expired");

  // Someone else's alert is not yours to tap.
  assert.equal(await store.skipAlert(alert.id, "2"), "not_found");
});
