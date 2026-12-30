import { test } from "node:test";
import assert from "node:assert/strict";
import { InlineKeyboard } from "grammy";
import { welcomeText } from "../src/bot.js";
import {
  addNavRow,
  closeKeyboard,
  exportKeyKeyboard,
  isExportDeleteAllowed,
} from "../src/nav.js";
import { tokenCardKeyboard } from "../src/tokenCard.js";

function buttons(kb: { inline_keyboard: unknown[][] }) {
  return kb.inline_keyboard.flat() as {
    text: string;
    callback_data?: string;
  }[];
}

test("welcome is short, classic, keeps address + warning + leaders CTA", () => {
  const text = welcomeText(", Emmanuel", "ABC123", true);
  assert.match(text, /Welcome to Pacer, Emmanuel/);
  assert.match(text, /Follow the pace-setters/);
  assert.match(text, /<code>ABC123<\/code>/);
  assert.match(text, /Hot wallet: keep only trading money here/);
  assert.match(text, /Tap 🏃 Leaders to start/);
  assert.ok(text.length < 600, `welcome too long: ${text.length}`);
  assert.match(welcomeText("", "ABC123", false), /Your Pacer wallet/);
});

test("nav row carries back, home and close", () => {
  const kb = addNavRow(new InlineKeyboard().text("X", "x"), {
    back: "menu:wallet",
  });
  const cbs = buttons(kb).map((b) => b.callback_data);
  assert.deepEqual(cbs, ["x", "menu:wallet", "menu:home", "nav:close"]);
  const labels = buttons(kb).map((b) => b.text);
  assert.ok(labels.some((t) => t.includes("Back")));
  assert.ok(labels.some((t) => t.includes("Close")));
});

test("close + export keyboards", () => {
  assert.equal(buttons(closeKeyboard())[0]?.callback_data, "nav:close");
  const del = buttons(exportKeyKeyboard())[0];
  assert.equal(del?.callback_data, "export:delete");
  assert.match(del!.text, /Delete now/);
});

test("export delete only for owner/chat/message match", () => {
  const entry = { userTelegramId: "7", chatId: 7, messageId: 42 };
  assert.equal(isExportDeleteAllowed(entry, "7", 7, 42), true);
  assert.equal(isExportDeleteAllowed(entry, "8", 7, 42), false);
  assert.equal(isExportDeleteAllowed(entry, "7", 9, 42), false);
  assert.equal(isExportDeleteAllowed(entry, "7", 7, 43), false);
  assert.equal(isExportDeleteAllowed(undefined, "7", 7, 42), false);
});

test("token card has home + close", () => {
  const kb = tokenCardKeyboard({
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    symbol: "BONK",
    name: null,
    priceUsd: 1,
    marketCapUsd: null,
    liquidityUsd: null,
    priceChange24hPct: null,
    usdcBalance: 0,
    position: null,
    positionValueUsd: null,
    defaultSizeUsd: 25,
    intentId: "00000000-0000-4000-8000-000000000000",
  } as never);
  const cbs = buttons(kb).map((b) => b.callback_data);
  assert.ok(cbs.includes("menu:home"));
  assert.ok(cbs.includes("nav:close"));
});
