import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { BOT_COMMANDS, createBot, mainMenu } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { InMemoryStore } from "../src/store.js";

const WALLET = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function flatButtons(keyboard: { inline_keyboard: unknown[][] }) {
  return keyboard.inline_keyboard.flat() as {
    text: string;
    callback_data?: string;
  }[];
}

test("main menu has a button for every feature", () => {
  const buttons = flatButtons(mainMenu());
  const byCallback = new Map(buttons.map((b) => [b.callback_data, b.text]));
  for (const cb of [
    "menu:wallet",
    "menu:leaders",
    "menu:trade",
    "menu:follow",
    "menu:positions",
    "menu:following",
    "menu:history",
    "menu:settings",
    "menu:pause:on",
    "menu:help",
  ]) {
    assert.ok(byCallback.has(cb), `missing menu button ${cb}`);
  }
  assert.match(byCallback.get("menu:trade")!, /Trade a token/);
  assert.match(byCallback.get("menu:follow")!, /Follow a wallet/);
  assert.match(byCallback.get("menu:pause:on")!, /Pause all/);
});

test("pause button reflects paused state", () => {
  const active = flatButtons(mainMenu({ paused: false }));
  const paused = flatButtons(mainMenu({ paused: true }));
  assert.match(
    active.find((b) => b.callback_data === "menu:pause:on")!.text,
    /⏸ Pause all/,
  );
  assert.match(
    paused.find((b) => b.callback_data === "menu:pause:off")!.text,
    /▶️ Resume all/,
  );
});

test("☰ command list includes every command handler", () => {
  const listed = BOT_COMMANDS.map((c) => c.command);
  for (const cmd of [
    "menu",
    "start",
    "wallet",
    "leaders",
    "follow",
    "buy",
    "following",
    "positions",
    "history",
    "settings",
    "pause",
    "resume",
    "cancel",
    "help",
  ]) {
    assert.ok(listed.includes(cmd), `/${cmd} missing from BOT_COMMANDS`);
  }
  for (const c of BOT_COMMANDS) {
    assert.ok(c.description.length > 0 && c.description.length <= 256);
  }
});

/* --------------------- Bot integration (mocked API) -------------------- */

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function makeBot() {
  const store = new InMemoryStore();
  const config = loadConfig({
    BOT_TOKEN: "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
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
  const lastMarkup = () => {
    const withMarkup = calls.filter((c) => c.payload.reply_markup);
    return withMarkup[withMarkup.length - 1]!.payload.reply_markup as {
      inline_keyboard: unknown[][];
    };
  };
  return { bot, store, calls, sendText, tap, texts, lastMarkup };
}

test("/menu shows the full main menu", async () => {
  const { sendText, texts, lastMarkup } = makeBot();
  await sendText("/menu");
  assert.match(texts().join("\n"), /Pacer/);
  const callbacks = flatButtons(lastMarkup()).map((b) => b.callback_data);
  assert.ok(callbacks.includes("menu:trade"));
  assert.ok(callbacks.includes("menu:follow"));
  assert.ok(callbacks.includes("menu:pause:on"));
});

test("Trade button prompts to paste a contract address", async () => {
  const { tap, texts, calls } = makeBot();
  await tap("menu:trade");
  assert.match(texts().join("\n"), /Paste a <b>contract address<\/b>/);
  assert.match(texts().join("\n"), /contract address/);
  // Toast answered + edited in place.
  assert.ok(calls.some((c) => c.method === "answerCallbackQuery"));
  assert.ok(calls.some((c) => c.method === "editMessageText"));
});

test("Follow button flow: paste address follows the wallet", async () => {
  const { tap, sendText, store, texts } = makeBot();
  await tap("menu:follow");
  assert.match(texts().join("\n"), /Follow a wallet/);
  await sendText("not an address");
  assert.match(texts().join("\n"), /doesn't look like a valid/);
  assert.equal((await store.listFollows("42")).length, 0);
  await sendText(WALLET);
  assert.match(texts().join("\n"), /Now following/);
  assert.equal((await store.listFollows("42")).length, 1);
});

test("follow flow: cancel word and expiry", async () => {
  const { tap, sendText, store, texts } = makeBot();
  await tap("menu:follow");
  await sendText("cancel");
  assert.match(texts().join("\n"), /Follow cancelled/);
  assert.equal((await store.listFollows("42")).length, 0);

  await tap("menu:follow");
  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 60 * 1000;
  try {
    await sendText(WALLET);
  } finally {
    Date.now = realNow;
  }
  assert.match(texts().join("\n"), /timed out/);
  assert.equal((await store.listFollows("42")).length, 0);
});

test("/follow with no address opens the paste flow", async () => {
  const { sendText, store, texts } = makeBot();
  await sendText("/follow");
  assert.match(texts().join("\n"), /Follow a wallet/);
  await sendText(WALLET);
  assert.equal((await store.listFollows("42")).length, 1);
});

test("pause toggle flips state and menu label", async () => {
  const { tap, store, texts, lastMarkup, calls } = makeBot();
  await tap("menu:pause:on");
  assert.equal((await store.getUserSettings("42")).paused, true);
  assert.match(texts().join("\n"), /all automation stopped/);
  // Confirmation message follows the edited menu, so search all markups.
  let toggle = calls
    .filter((c) => c.payload.reply_markup)
    .flatMap((c) =>
      flatButtons(
        c.payload.reply_markup as { inline_keyboard: unknown[][] },
      ),
    )
    .filter((b) => b.callback_data?.startsWith("menu:pause:"))
    .at(-1)!;
  assert.match(toggle.text, /Resume all/);
  assert.match(texts().join("\n"), /<b>Paused<\/b>/);
  assert.ok(
    calls.some(
      (c) =>
        c.method === "answerCallbackQuery" &&
        String(c.payload.text ?? "").includes("paused"),
    ),
  );

  await tap("menu:pause:off");
  assert.equal((await store.getUserSettings("42")).paused, false);
  toggle = calls
    .filter((c) => c.payload.reply_markup)
    .flatMap((c) =>
      flatButtons(
        c.payload.reply_markup as { inline_keyboard: unknown[][] },
      ),
    )
    .filter((b) => b.callback_data?.startsWith("menu:pause:"))
    .at(-1)!;
  assert.match(toggle.text, /Pause all/);
  assert.match(texts().join("\n"), /<b>Resumed<\/b>/);
});
