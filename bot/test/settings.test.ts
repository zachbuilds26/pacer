import { test } from "node:test";
import assert from "node:assert/strict";
import { InlineKeyboard } from "grammy";
import { defaultCopyAmountFeedback } from "../src/bot.js";
import { addNavRow } from "../src/nav.js";

test("changing default copy amount: toast + confirmation message", () => {
  const fb = defaultCopyAmountFeedback(25, 50);
  assert.equal(fb.changed, true);
  assert.equal(fb.toast, "Default copy amount: $50 ⭐");
  assert.match(
    fb.confirmation ?? "",
    /⭐ <b>Default copy amount set to \$50<\/b> — copy alerts will lead with this size\./,
  );
});

test("re-tapping same default amount: Already toast, no new message", () => {
  const fb = defaultCopyAmountFeedback(25, 25);
  assert.equal(fb.changed, false);
  assert.equal(fb.toast, "Already $25");
  assert.equal(fb.confirmation, null);
});

test("confirmation keyboard carries main menu + close nav", () => {
  const kb = addNavRow(new InlineKeyboard());
  const cbs = (
    kb.inline_keyboard.flat() as { callback_data?: string }[]
  ).map((b) => b.callback_data);
  assert.deepEqual(cbs, ["menu:home", "nav:close"]);
});

import { changeFeedback } from "../src/bot.js";
import { parseUserSettings } from "../src/store.js";
import { formatCopyAlert } from "../src/watcher.js";

test("changeFeedback: changed gets confirmation, re-tap is toast-only", () => {
  const changed = changeFeedback({
    changed: true,
    toast: "🔔 Alerts ON",
    confirmation: "✅ Alerts on",
    alreadyToast: "Already on",
  });
  assert.equal(changed.confirmation, "✅ Alerts on");
  const same = changeFeedback({
    changed: false,
    toast: "🔔 Alerts ON",
    confirmation: "✅ Alerts on",
    alreadyToast: "Already on",
  });
  assert.equal(same.toast, "Already on");
  assert.equal(same.confirmation, null);
});

test("custom default copy amount parses; junk falls back to $25", () => {
  assert.equal(parseUserSettings({ defaultCopyUsd: 37 }).defaultCopyUsd, 37);
  assert.equal(
    parseUserSettings({ defaultCopyUsd: 12.5 }).defaultCopyUsd,
    12.5,
  );
  assert.equal(parseUserSettings({ defaultCopyUsd: 0 }).defaultCopyUsd, 25);
  assert.equal(parseUserSettings({ defaultCopyUsd: "37" }).defaultCopyUsd, 25);
  assert.equal(
    parseUserSettings({ defaultCopyUsd: 99999 }).defaultCopyUsd,
    25,
  );
});

test("copy alert: custom default leads starred, no duplicates", () => {
  const alert = {
    id: "9",
    userTelegramId: "1",
    leaderTradeId: "3",
    status: "pending" as const,
    copySizeUsd: null,
    expiresAt: new Date(),
    createdAt: new Date(),
  };
  const trade = {
    id: "3",
    leaderWallet: "7xKzTG2F3sVnQpL8mR4dYwXbNcHeJaUo5tG9fK2mPqRs",
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    side: "buy" as const,
    usd: 1000,
    mcapUsd: null,
    txSignature: "sig",
    occurredAt: new Date(),
  };
  const custom = formatCopyAlert({
    alert,
    trade,
    leader: null,
    token: null,
    defaultCopyUsd: 37,
  });
  assert.deepEqual(
    custom.buttons.map((b) => b.label),
    ["🟢 Copy $37 ⭐", "🟢 Copy $10", "🟢 Copy $25", "🟢 Copy $50", "⏭ Skip"],
  );
  assert.equal(custom.buttons[0]?.data, "alert:copy:9:37");
  const standard = formatCopyAlert({
    alert,
    trade,
    leader: null,
    token: null,
    defaultCopyUsd: 25,
  });
  assert.deepEqual(
    standard.buttons.map((b) => b.label),
    ["🟢 Copy $25 ⭐", "🟢 Copy $10", "🟢 Copy $50", "⏭ Skip"],
  );
});

import { autoCopySellPctFeedback, parseSellPct } from "../src/bot.js";

test("parseSellPct: 1-100 whole percent only", () => {
  assert.equal(parseSellPct("40"), 40);
  assert.equal(parseSellPct(" 40% "), 40);
  assert.equal(parseSellPct("100"), 100);
  assert.equal(parseSellPct("0"), null);
  assert.equal(parseSellPct("101"), null);
  assert.equal(parseSellPct("-5"), null);
  assert.equal(parseSellPct("abc"), null);
  assert.equal(parseSellPct(""), null);
});

test("autoCopySellPctFeedback: confirmation on change, toast-only re-tap", () => {
  const wallet = "7xKzTG2F3sVnQpL8mR4dYwXbNcHeJaUo5tG9fK2mPqRs";
  const changed = autoCopySellPctFeedback(null, 50, wallet, true);
  assert.equal(changed.changed, true);
  assert.match(changed.confirmation!, /Auto copy-sell amount set to 50%/);
  const match = autoCopySellPctFeedback(50, null, wallet, false);
  assert.match(match.confirmation!, /Match leader/);
  assert.match(match.confirmation!, /still OFF/);
  const same = autoCopySellPctFeedback(50, 50, wallet, true);
  assert.equal(same.changed, false);
  assert.equal(same.confirmation, null);
  assert.equal(same.toast, "Already 50%");
});
