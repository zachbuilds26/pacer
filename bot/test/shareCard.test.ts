import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buyCardSvg,
  escapeXml,
  isShareOwner,
  pnlCardSvg,
  renderCardPng,
} from "../src/shareCard.js";

const MINT = "7hTr2S7zQv3k3ZEezuuTE9UgAY3gDhTuZWAuGQJtrgdD";

test("PnL card: green up, red down, brand footer, real numbers", () => {
  const up = pnlCardSvg({
    symbol: "WIF",
    name: "dogwifhat",
    mint: MINT,
    costUsd: 25,
    valueUsd: 60.5,
    realized: false,
  });
  assert.match(up, /\+142\.0%/);
  assert.match(up, /#22D39A/);
  assert.match(up, /@PacerTradeBot/);
  assert.match(up, /Follow the pace-setters/);
  assert.match(up, /PACER/);
  const down = pnlCardSvg({
    symbol: "WIF",
    mint: MINT,
    costUsd: 50,
    valueUsd: 30,
    realized: true,
  });
  assert.match(down, /-40\.0%/);
  assert.match(down, /#FF5C5C/);
  assert.match(down, /REALIZED PnL/);
});

test("buy card: COPIED vs BOUGHT, leader shortened, mcap only when known", () => {
  const copy = buyCardSvg({
    symbol: "POPCAT",
    mint: MINT,
    usd: 25,
    source: "copy",
    marketCapUsd: 54_000,
    leaderWallet: MINT,
  });
  assert.match(copy, /COPIED/);
  assert.match(copy, /of \$POPCAT/);
  assert.match(copy, /Market cap at buy/);
  assert.match(copy, /7hTr…rgdD/);
  const manual = buyCardSvg({
    symbol: "POPCAT",
    mint: MINT,
    usd: 10,
    source: "manual",
  });
  assert.match(manual, /BOUGHT/);
  assert.doesNotMatch(manual, /Market cap/);
  assert.doesNotMatch(manual, /Following/);
});

test("attacker-controlled symbol/name are XML-escaped and clamped", () => {
  const svg = pnlCardSvg({
    symbol: '<script>"x"</script>AAAAAAAAAAAAAAAAAAAA',
    name: "a & b <c>",
    mint: MINT,
    costUsd: 10,
    valueUsd: 20,
    realized: false,
  });
  assert.doesNotMatch(svg, /<script>/);
  assert.match(svg, /&lt;script&gt;/);
  assert.match(svg, /a &amp; b &lt;c&gt;/);
  assert.equal(escapeXml(`<a href="x">'`), "&lt;a href=&quot;x&quot;&gt;&apos;");
});

test("rendered PNG: magic bytes and 1200x675 dimensions", () => {
  const png = renderCardPng(
    pnlCardSvg({
      symbol: "WIF",
      mint: MINT,
      costUsd: 25,
      valueUsd: 60.5,
      realized: false,
    }),
  );
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 675);
  assert.ok(png.length > 5_000);
});

test("ownership gate: only the record owner can share", () => {
  assert.equal(isShareOwner({ userTelegramId: "111" }, "111"), true);
  assert.equal(isShareOwner({ userTelegramId: "111" }, "222"), false);
  assert.equal(isShareOwner(null, "111"), false);
  assert.equal(isShareOwner(undefined, "111"), false);
});

test("comet mascot moods: profit confetti, loss rain, buy flag", async () => {
  const { cometMascot } = await import("../src/shareCard.js");
  assert.match(cometMascot("profit"), /#A6FF3E/);
  assert.match(cometMascot("loss"), /#6FA8C9/);
  assert.match(cometMascot("loss"), /#FF5C5C/);
  assert.match(cometMascot("buy"), /M 1086 168/);
});

import {
  DEFAULT_SHARE_OPTIONS,
  nextShareOptions,
} from "../src/shareCard.js";
import { parseUserSettings } from "../src/store.js";

test("share options: defaults wallet off, $/%/entry on; parse guard", () => {
  const defaults = parseUserSettings({});
  assert.equal(defaults.shareShowWallet, false);
  assert.equal(defaults.shareShowProfitUsd, true);
  assert.equal(defaults.shareShowPct, true);
  assert.equal(defaults.shareShowEntryCurrent, true);
  const stored = parseUserSettings({
    shareShowWallet: true,
    shareShowProfitUsd: false,
    shareShowPct: false, // both off in storage -> % forced back on
    shareShowEntryCurrent: false,
  });
  assert.equal(stored.shareShowWallet, true);
  assert.equal(stored.shareShowProfitUsd, false);
  assert.equal(stored.shareShowPct, true);
  assert.equal(stored.shareShowEntryCurrent, false);
});

test("share options guard: cannot turn both $ and % off", () => {
  const noProfit = nextShareOptions(DEFAULT_SHARE_OPTIONS, "profit");
  assert.equal(noProfit.blocked, false);
  assert.equal(noProfit.options.showProfitUsd, false);
  const blocked = nextShareOptions(noProfit.options, "pct");
  assert.equal(blocked.blocked, true);
  assert.deepEqual(blocked.options, noProfit.options);
  const noPct = nextShareOptions(DEFAULT_SHARE_OPTIONS, "pct");
  assert.equal(nextShareOptions(noPct.options, "profit").blocked, true);
  // Wallet/entry toggles never block.
  assert.equal(nextShareOptions(noProfit.options, "wallet").blocked, false);
  assert.equal(nextShareOptions(noProfit.options, "entry").blocked, false);
});

test("PnL card options: hidden lines, $ headline when % off, wallet line", () => {
  const data = {
    symbol: "WIF",
    mint: MINT,
    costUsd: 25,
    valueUsd: 60.5,
    realized: false,
  };
  const full = pnlCardSvg(data);
  assert.match(full, /\+142\.0%/);
  assert.match(full, /\+\$35\.50/);
  assert.match(full, /In \$25/);
  assert.doesNotMatch(full, /Wallet /);

  const pctOnly = pnlCardSvg(data, { showProfitUsd: false });
  assert.match(pctOnly, /\+142\.0%/);
  assert.doesNotMatch(pctOnly, /\+\$35\.50/);

  const usdHeadline = pnlCardSvg(data, { showPct: false });
  assert.doesNotMatch(usdHeadline, /\+142\.0%/);
  assert.match(usdHeadline, /\+\$35\.50/);

  const minimal = pnlCardSvg(data, {
    showProfitUsd: false,
    showEntryCurrent: false,
    showWallet: true,
    walletAddress: MINT,
  });
  assert.doesNotMatch(minimal, /In \$25/);
  assert.match(minimal, /Wallet 7hTr…rgdD/);

  // Both off passed directly: builder defensively keeps %.
  const bothOff = pnlCardSvg(data, { showProfitUsd: false, showPct: false });
  assert.match(bothOff, /\+142\.0%/);
});

test("buy card options: wallet toggle only", () => {
  const data = { symbol: "POPCAT", mint: MINT, usd: 25, source: "manual" as const };
  assert.doesNotMatch(buyCardSvg(data), /Wallet /);
  const withWallet = buyCardSvg(data, {
    showWallet: true,
    walletAddress: MINT,
    showProfitUsd: false,
    showPct: false,
    showEntryCurrent: false,
  });
  assert.match(withWallet, /Wallet 7hTr…rgdD/);
  assert.match(withWallet, /BOUGHT/);
});

test("cards use Montserrat display + Josefin Sans small text", () => {
  const svg = pnlCardSvg({
    symbol: "WIF",
    mint: MINT,
    costUsd: 25,
    valueUsd: 50,
    realized: false,
  });
  assert.match(svg, /font-family="Montserrat"/);
  assert.match(svg, /font-family="Josefin Sans"/);
  assert.doesNotMatch(svg, /DejaVu/);
});
