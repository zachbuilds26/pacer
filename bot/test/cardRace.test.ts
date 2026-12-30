import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createBot } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { InMemoryStore } from "../src/store.js";

/*
 * Regression: paste CA1 (slow chart fetch), then paste CA2 before
 * CA1 finishes. Webhook updates run concurrently, so without a
 * latest-request guard CA1's chart/card land AFTER CA2's — the user
 * sees the previous token's chart under the new token. Only the
 * newest paste may deliver its chart + card, paired and in order.
 */

const MINT_A = "DtcicPCKTKeAh7TDEzTym3hXeoHAoMiBdYJhMYxZpump";
const MINT_B = "61ZExsqwkQdbSBDjkPYya4UFHGvCtDCTAzz34iYuf4A4";
const MINT_C = "aqQRs3UJmHs7ktoLo46HZAzvG9P3oCoZ41nENqFbory";
const MINT_D = "7jfEeTqdvaTg3WQ561gKRj5fvw1ACrHj1vzEoe1Dpump";

const CANDLES = {
  candles: Array.from({ length: 12 }, (_, i) => ({
    t: 1_700_000_000 + i * 3600,
    o: 1 + i * 0.01,
    h: 1.02 + i * 0.01,
    l: 0.99 + i * 0.01,
    c: 1.01 + i * 0.01,
    v: 100,
  })),
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Mock every outbound fetch; mint A's candles are deliberately slow. */
function installFetchMock(slowMint: string | null, mode: "ok" | "primary-down" | "all-down" = "ok"): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(
      typeof input === "string"
        ? input
        : (input as { url?: string })?.url ?? input,
    );
    if (url.includes("/candles")) {
      if (mode !== "ok") return new Response("{}", { status: 502 });
      if (slowMint && url.includes(slowMint)) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
      return jsonResponse(CANDLES);
    }
    if (url.includes("vibed.cards")) {
      const symbol = url.includes(MINT_A) ? "AAA" : url.includes(MINT_B) ? "BBB" : url.includes(MINT_D) ? "DDD" : "CCC";
      return jsonResponse({ symbol, name: `${symbol} Token`, price: 1.5, mcap: 2_000_000 });
    }
    if (url.includes("dexscreener.com")) return jsonResponse({ pairs: [] });
    if (url.includes("geckoterminal.com")) {
      if (mode === "all-down") return new Response("{}", { status: 429 });
      if (url.includes("/pools/") && url.includes("/ohlcv/")) {
        return jsonResponse({
          data: { attributes: { ohlcv_list: CANDLES.candles.map((c) => [c.t, c.o, c.h, c.l, c.c, c.v]) } },
        });
      }
      return jsonResponse({ data: [{ attributes: { address: "pool1" } }] });
    }
    // Solana RPC etc.: fail fast; balances are best-effort on the card.
    throw new Error("mocked network failure");
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function makeBot() {
  const store = new InMemoryStore();
  const config = loadConfig({
    BOT_TOKEN: "123456:test-token-test-token-test",
    WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
    VIBED_TERMINAL_KEY: "pk_term_test",
    SOLANA_RPC_URL: "https://rpc.invalid",
  });
  const bot = createBot(config, store);
  const calls: ApiCall[] = [];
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
  function sendText(text: string): Promise<void> {
    return bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: updateId,
        date: 0,
        chat,
        from,
        text,
      },
    } as never);
  }
  /** Delivered sequence: "photo" or the card text, in send order. */
  function delivered(): string[] {
    return calls
      .filter((c) => c.method === "sendPhoto" || c.method === "sendMessage")
      .map((c) =>
        c.method === "sendPhoto" ? "photo" : String(c.payload.text ?? ""),
      );
  }
  return { calls, sendText, delivered };
}

test("rapid sequential pastes: every CA gets its own chart+card, in order", async () => {
  const restore = installFetchMock(MINT_A); // CA1 chart fetch is slow
  try {
    const { sendText, delivered } = makeBot();
    // Paste CA2 while CA1's chart is still loading: neither may be
    // dropped and CA1's chart must not land under CA2 (queue order).
    const first = sendText(MINT_A);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = sendText(MINT_B);
    await Promise.all([first, second]);
    const seq = delivered();
    assert.equal(seq.length, 4, JSON.stringify(seq));
    assert.equal(seq[0], "photo");
    assert.match(seq[1] ?? "", /AAA/);
    assert.equal(seq[2], "photo");
    assert.match(seq[3] ?? "", /BBB/);
  } finally {
    restore();
  }
});

test("four sequential pastes spaced apart: four charts delivered", async () => {
  const restore = installFetchMock(null);
  try {
    const { sendText, delivered } = makeBot();
    for (const mint of [MINT_A, MINT_B, MINT_C, MINT_D]) {
      await sendText(mint);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const seq = delivered();
    assert.equal(seq.filter((x) => x === "photo").length, 4, JSON.stringify(seq));
    assert.equal(seq.length, 8, JSON.stringify(seq));
    for (const [i, sym] of ["AAA", "BBB", "CCC", "DDD"].entries()) {
      assert.equal(seq[i * 2], "photo");
      assert.match(seq[i * 2 + 1] ?? "", new RegExp(sym));
    }
  } finally {
    restore();
  }
});

test("three sequential pastes each get their own paired chart+card", async () => {
  const restore = installFetchMock(null);
  try {
    const { calls, sendText, delivered } = makeBot();
    await sendText(MINT_A);
    await sendText(MINT_B);
    await sendText(MINT_C);

    const seq = delivered();
    assert.equal(seq.length, 6, JSON.stringify(seq));
    assert.equal(seq[0], "photo");
    assert.match(seq[1] ?? "", /AAA/);
    assert.equal(seq[2], "photo");
    assert.match(seq[3] ?? "", /BBB/);
    assert.equal(seq[4], "photo");
    assert.match(seq[5] ?? "", /CCC/);
    // Typing immediately on paste, upload_photo before chart photos.
    const actions = calls
      .filter((c) => c.method === "sendChatAction")
      .map((c) => String(c.payload.action));
    assert.ok(actions.includes("typing"), JSON.stringify(actions));
    assert.ok(actions.includes("upload_photo"), JSON.stringify(actions));
    const firstPhotoAt = calls.findIndex((c) => c.method === "sendPhoto");
    const firstTypingAt = calls.findIndex(
      (c) => c.method === "sendChatAction" && c.payload.action === "typing",
    );
    assert.ok(firstTypingAt >= 0 && firstTypingAt < firstPhotoAt);
  } finally {
    restore();
  }
});

test("primary candles down: fallback chart still delivered per paste", async () => {
  const restore = installFetchMock(null, "primary-down");
  try {
    const { sendText, delivered } = makeBot();
    await sendText(MINT_A);
    await sendText(MINT_B);
    const seq = delivered();
    assert.equal(seq.filter((x) => x === "photo").length, 2, JSON.stringify(seq));
  } finally {
    restore();
  }
});

test("all candle sources down: card + honest chart note, no photo", async () => {
  const restore = installFetchMock(null, "all-down");
  try {
    const { sendText, delivered } = makeBot();
    await sendText(MINT_A);
    const seq = delivered();
    assert.equal(seq.filter((x) => x === "photo").length, 0, JSON.stringify(seq));
    assert.match(seq[0] ?? "", /Chart unavailable/);
  } finally {
    restore();
  }
});
