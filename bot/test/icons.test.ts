import { test } from "node:test";
import assert from "node:assert/strict";
import {
  configureIcons,
  decorateButton,
  decorateMarkup,
  icon,
  ICONS,
} from "../src/icons.js";
import { pnlEmoji } from "../src/format.js";
import { loadConfig } from "../src/config.js";

test("icons off: plain fallback emoji, no tg-emoji entities", () => {
  configureIcons(false);
  assert.equal(icon("usdc"), "💵");
  assert.equal(icon("sol"), "◎");
  assert.equal(icon("buy"), "🟢");
  assert.equal(icon("sell"), "🔴");
  assert.equal(pnlEmoji(5), "🟢");
  assert.equal(pnlEmoji(-5), "🔴");
  assert.equal(pnlEmoji(0), "⚪");
});

test("icons on: tg-emoji entities with sourced IDs and valid fallbacks", () => {
  configureIcons(true);
  try {
    for (const name of ["usdc", "sol", "buy", "sell", "up", "down"] as const) {
      const html = icon(name);
      assert.match(
        html,
        new RegExp(
          `^<tg-emoji emoji-id="${ICONS[name].id}">.+</tg-emoji>$`,
        ),
      );
      // IDs are numeric strings (precision-safe), fallbacks non-empty.
      assert.match(ICONS[name].id, /^\d{15,}$/);
      assert.ok(ICONS[name].entityFallback.length > 0);
      assert.ok(ICONS[name].source.length > 0);
    }
    assert.match(pnlEmoji(5), /tg-emoji/);
  } finally {
    configureIcons(false);
  }
});

test("buttons: style always, icon + clean label only when enabled", () => {
  configureIcons(false);
  const off = decorateButton({ text: "🟢 Buy $25 ⭐", callback_data: "x" });
  assert.equal(off.style, "success");
  assert.equal(off.text, "🟢 Buy $25 ⭐");
  assert.equal(off.icon_custom_emoji_id, undefined);

  configureIcons(true);
  try {
    const buy = decorateButton({ text: "🟢 Copy $10", callback_data: "x" });
    assert.equal(buy.style, "success");
    assert.equal(buy.text, "Copy $10");
    assert.equal(buy.icon_custom_emoji_id, ICONS.buy.id);

    const sell = decorateButton({ text: "🔴 Sell all", callback_data: "y" });
    assert.equal(sell.style, "danger");
    assert.equal(sell.text, "Sell all");
    assert.equal(sell.icon_custom_emoji_id, ICONS.sell.id);

    const other = decorateButton({ text: "🏠 Main menu", callback_data: "z" });
    assert.equal(other.style, undefined);
    assert.equal(other.icon_custom_emoji_id, undefined);
    assert.equal(other.text, "🏠 Main menu");
  } finally {
    configureIcons(false);
  }
});

test("decorateMarkup walks rows and ignores junk", () => {
  configureIcons(true);
  try {
    const markup = {
      inline_keyboard: [
        [{ text: "🟢 Buy $10", callback_data: "a" }],
        [{ text: "⏭ Skip", callback_data: "b" }, null, "junk"],
      ],
    };
    decorateMarkup(markup);
    assert.equal(
      (markup.inline_keyboard[0]![0] as { text: string }).text,
      "Buy $10",
    );
    assert.equal(
      (markup.inline_keyboard[0]![0] as { style?: string }).style,
      "success",
    );
    assert.equal(decorateMarkup(null), null);
    assert.deepEqual(decorateMarkup({}), {});
  } finally {
    configureIcons(false);
  }
});

test("CUSTOM_EMOJI config flag parses and validates", () => {
  const base = {
    BOT_TOKEN: "123456:AAEabcdefghijklmnopqrstuvwxyz0123456789",
    WALLET_MASTER_KEY: Buffer.alloc(32).toString("base64"),
  };
  assert.equal(loadConfig(base).customEmoji, false);
  assert.equal(loadConfig({ ...base, CUSTOM_EMOJI: "on" }).customEmoji, true);
  assert.equal(loadConfig({ ...base, CUSTOM_EMOJI: "off" }).customEmoji, false);
  assert.throws(() => loadConfig({ ...base, CUSTOM_EMOJI: "yes" }), /CUSTOM_EMOJI/);
});
