import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chartCardSvg,
  chartControlsKeyboard,
  chartGeometry,
  downsampleCandles,
  fetchJupiterCandles,
  parseCandles,
  parseJupiterCandles,
  parseOhlcvList,
  PLOT,
  renderCardPng,
  selectChartCandles,
  windowChangePct,
  type Candle,
} from "../src/chartCard.js";
import { tokenCardKeyboard, type TokenCardData } from "../src/tokenCard.js";

const MINT = "7hTr2S7zQv3k3ZEezuuTE9UgAY3gDhTuZWAuGQJtrgdD";

function candle(t: number, o: number, c: number): Candle {
  return { t, o, h: Math.max(o, c) * 1.05, l: Math.min(o, c) * 0.95, c, v: 100 };
}

test("parseCandles: validates, sorts, dedupes, drops junk", () => {
  const parsed = parseCandles({
    candles: [
      { t: 200, o: 2, h: 3, l: 1.5, c: 2.5, v: 10 },
      { t: 100, o: "1", h: "1.4", l: "0.9", c: "1.2", v: "5" },
      { t: 200, o: 2, h: 3, l: 1.5, c: 2.6, v: 11 }, // dup time, last wins
      { t: 300, o: -1, h: 1, l: 1, c: 1 }, // negative open
      { t: 400, o: 1, h: 0.5, l: 0.4, c: 1 }, // high below open
      { t: "x", o: 1, h: 2, l: 0.5, c: 1 },
      null,
      "junk",
    ],
  });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.t, 100);
  assert.equal(parsed[1]!.c, 2.6);
  assert.deepEqual(parseCandles(null), []);
  assert.deepEqual(parseCandles({}), []);
});

test("parseCandles: realistic live payload shape (regression)", () => {
  // Shape captured from the live terminal candles endpoint:
  // unix-second t, tiny float prices, float volume, oldest first.
  const parsed = parseCandles({
    candles: [
      { t: 1797811200, o: 0.0029603402331387584, h: 0.0029603402331387584, l: 0.0028861745355400203, c: 0.0028861745355400203, v: 1519.3130867971327 },
      { t: 1797814800, o: 0.0028861745355400203, h: 0.0029391626010851282, l: 0.002874341623753505, c: 0.002905795191387192, v: 246.750644547866 },
      { t: 1797818400, o: 0.002905795191387192, h: 0.0029226742529867684, l: 0.0028541420713987923, c: 0.0028541420713987923, v: 416.4515167896779 },
    ],
  });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0]!.t, 1797811200);
});

test("parseOhlcvList: fallback payload newest-first sorts oldest-first", () => {
  const parsed = parseOhlcvList({
    data: {
      attributes: {
        ohlcv_list: [
          [1797818400, 0.0029, 0.00292, 0.00285, 0.00285, 416.4],
          [1797811200, 0.00296, 0.00296, 0.00288, 0.00288, 1519.3],
          ["junk"],
        ],
      },
    },
  });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.t, 1797811200);
  assert.deepEqual(parseOhlcvList(null), []);
  assert.deepEqual(parseOhlcvList({ data: {} }), []);
});

test("downsampleCandles: OHLC-preserving aggregation", () => {
  const many = Array.from({ length: 200 }, (_, i) =>
    candle(1000 + i * 60, 1 + i * 0.01, 1 + (i + 1) * 0.01),
  );
  const down = downsampleCandles(many);
  assert.ok(down.length <= 42 && down.length >= 36); // wide, readable bodies
  assert.equal(down[0]!.o, many[0]!.o);
  assert.equal(down[down.length - 1]!.c, many[many.length - 1]!.c);
  assert.equal(
    Math.max(...down.map((c) => c.h)),
    Math.max(...many.map((c) => c.h)),
  );
  assert.equal(downsampleCandles(many.slice(0, 10)).length, 10);
});

test("chartGeometry + windowChangePct math", () => {
  const candles = [candle(1, 1, 1.5), candle(2, 1.5, 2)];
  const geo = chartGeometry(candles);
  assert.ok(geo.y(geo.max) < geo.y(geo.min)); // higher price = higher up
  assert.ok(Math.abs(geo.y(geo.max) - PLOT.top) < 0.001);
  assert.ok(Math.abs(geo.y(geo.min) - PLOT.bottom) < 0.001);
  assert.ok(geo.x(0) > PLOT.left && geo.x(1) < PLOT.right);
  assert.equal(windowChangePct(candles), 100);
  assert.equal(windowChangePct([candles[0]!]), null);
});

test("chart card SVG: branding, stats, escaping, green/red window", () => {
  const up = chartCardSvg({
    symbol: "WIF<script>",
    name: "dog & hat",
    mint: MINT,
    timeframe: "4h",
    candles: [candle(1, 1, 1.2), candle(2, 1.2, 1.5), candle(3, 1.5, 1.4)],
    priceUsd: 1.4,
    priceChange24hPct: 12.5,
    marketCapUsd: 1_400_000,
    liquidityUsd: 250_000,
  });
  assert.match(up, /PACER/);
  assert.match(up, /@PacerTradeBot/);
  assert.match(up, /4H/);
  assert.match(up, /Mcap \$1\.4M/);
  assert.match(up, /Liquidity \$250k/);
  assert.match(up, /\+12\.5% <tspan[^>]*>24h<\/tspan>/);
  assert.match(up, /#22D39A/);
  assert.doesNotMatch(up, /<script>/);
  assert.match(up, /&lt;script&gt;/);
  assert.match(up, /dog &amp; hat/);

  const down = chartCardSvg({
    symbol: "WIF",
    mint: MINT,
    timeframe: "1D",
    candles: [candle(1, 2, 1.5), candle(2, 1.5, 1)],
    priceUsd: null, // falls back to last close
    priceChange24hPct: null,
    marketCapUsd: null,
    liquidityUsd: null,
  });
  assert.match(down, /-50\.0%/);
  assert.match(down, /#FF5C5C/);
  assert.doesNotMatch(down, /Mcap/);
});

test("candles render as wide bodies with wicks, no connecting line", () => {
  const candles = Array.from({ length: 120 }, (_, i) =>
    candle(i * 60, 1 + Math.sin(i / 6) * 0.3, 1 + Math.sin((i + 1) / 6) * 0.3),
  );
  const geo = chartGeometry(downsampleCandles(candles));
  assert.ok(geo.candleWidth >= 14, `body width ${geo.candleWidth}`);
  const svg = chartCardSvg({
    symbol: "WIF",
    mint: MINT,
    timeframe: "1h",
    candles,
    priceUsd: 1.1,
    priceChange24hPct: 3,
    marketCapUsd: 1_000_000,
    liquidityUsd: 100_000,
  });
  const rects = [...svg.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)" height="([\d.]+)" rx="3"/g)];
  assert.ok(rects.length >= 36 && rects.length <= 42);
  for (const [, w, h] of rects) {
    assert.ok(Number(w) >= 14);
    assert.ok(Number(h) >= 7);
  }
  assert.doesNotMatch(svg, /polyline|<path/); // candles only, no line chart
});

test("chart card renders a real 1200x675 PNG", () => {
  const svg = chartCardSvg({
    symbol: "WIF",
    mint: MINT,
    timeframe: "1h",
    candles: Array.from({ length: 48 }, (_, i) =>
      candle(i * 60, 1 + Math.sin(i / 5) * 0.2, 1 + Math.sin((i + 1) / 5) * 0.2),
    ),
    priceUsd: 1.1,
    priceChange24hPct: 3,
    marketCapUsd: 1_000_000,
    liquidityUsd: 100_000,
  });
  const png = renderCardPng(svg);
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 675);
});

test("token card keyboard carries the branded Chart button", () => {
  const data: TokenCardData = {
    mint: MINT,
    symbol: "WIF",
    name: "dogwifhat",
    priceUsd: 1.4,
    marketCapUsd: 1_000_000,
    liquidityUsd: 100_000,
    priceChange24hPct: 5,
    pairCreatedAtMs: null,
    volume24hUsd: null,
    usdcBalance: 50,
    position: null,
    positionValueUsd: null,
    defaultSizeUsd: 25,
    intentId: "123e4567-e89b-12d3-a456-426614174000",
  };
  const buttons = tokenCardKeyboard(data).inline_keyboard.flat();
  const chart = buttons.find((b) => b.text.includes("Chart") && "callback_data" in b);
  assert.ok(chart && "callback_data" in chart);
  assert.equal(
    (chart as { callback_data: string }).callback_data,
    `chart:${data.intentId}:1h`,
  );
});

test("minimal auto chart: big ticker + price header, stats under, no timeframe header", () => {
  const svg = chartCardSvg(
    {
      symbol: "WIF",
      name: "dogwifhat",
      mint: MINT,
      timeframe: "1h",
      candles: [candle(1, 1, 1.2), candle(2, 1.2, 1.5), candle(3, 1.5, 1.4)],
      priceUsd: 1.4,
      priceChange24hPct: 12.5,
      marketCapUsd: 1_400_000,
      liquidityUsd: 250_000,
    },
    { variant: "minimal" },
  );
  assert.match(svg, /PACER/);
  assert.match(svg, /@PacerTradeBot/);
  assert.doesNotMatch(svg, />1H</); // no timeframe label on auto chart
  assert.doesNotMatch(svg, /this window/);
  assert.match(svg, /dogwifhat/); // small name under big ticker
  // Token info row under the candles (y=584, below plot bottom 528).
  assert.match(svg, /x="64" y="196"[^>]*font-size="76"[^>]*>\$WIF</);
  assert.match(svg, /x="1136" y="196" text-anchor="end"[^>]*font-size="68"[^>]*>\$1\.40</);
  assert.match(svg, /y="244"[^>]*>\+12\.5% /);
  assert.match(svg, /y="584"[^>]*>Mcap \$1\.4M {3}· {3}Liquidity \$250k</);
  const rects = [...svg.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)" height="([\d.]+)" rx="3"/g)];
  assert.equal(rects.length, 3); // real wide-body candles still
});

test("chart controls keyboard: timeframes + refresh + full chart (deep view only)", () => {
  const intentId = "123e4567-e89b-12d3-a456-426614174000";
  const buttons = chartControlsKeyboard(intentId, "4h", MINT).inline_keyboard.flat();
  const labels = buttons.map((b) => b.text);
  assert.ok(labels.includes("1H") && labels.includes("✅ 4H") && labels.includes("1D"));
  assert.ok(labels.some((l) => l.includes("Refresh")));
  const refresh = buttons.find((b) => b.text.includes("Refresh")) as { callback_data: string };
  assert.equal(refresh.callback_data, `chart:${intentId}:4h`);
});

test("selectChartCandles: recent raw candles, bodies dominate wicks", () => {
  // Long history with extreme wicks: aggregating buckets would make
  // tiny bodies + huge wicks. Drawing recent raw candles must not.
  const many = Array.from({ length: 168 }, (_, i) => {
    const base = 1 + Math.sin(i / 7) * 0.15;
    return {
      t: i * 3600,
      o: base,
      h: base * 1.6,
      l: base * 0.55,
      c: base * 1.04,
      v: 100,
    } satisfies Candle;
  });
  const selected = selectChartCandles(many);
  assert.equal(selected.length, 42);
  assert.equal(selected[0]!.t, many[126]!.t);
  const svg = chartCardSvg({
    symbol: "WIF",
    mint: MINT,
    timeframe: "1h",
    candles: many,
    priceUsd: 1.1,
    priceChange24hPct: 3,
    marketCapUsd: 1_000_000,
    liquidityUsd: 100_000,
  });
  const rects = [...svg.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)" height="([\d.]+)" rx="3"/g)];
  assert.equal(rects.length, 42);
  for (const [, w, h] of rects) {
    assert.ok(Number(w) >= 14, `body width ${w}`);
    assert.ok(Number(h) >= 7, `body height ${h}`);
  }
  // Big header kept, no caption machinery in the image.
  assert.match(svg, /font-size="76"/);
  assert.match(svg, /font-size="68"/);
});

test("parseJupiterCandles: datapi shape maps + drops junk", () => {
  const parsed = parseJupiterCandles({
    candles: [
      { time: 1798268400, open: 5.76e-6, high: 6.03e-6, low: 5.76e-6, close: 5.76e-6, volume: 13559.7 },
      { time: 1798272000, open: 5.76e-6, high: 6.1e-6, low: 5.5e-6, close: 6.0e-6, volume: 900 },
      { time: "x", open: 1, high: 2, low: 0.5, close: 1 },
      null,
    ],
  });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.o, 5.76e-6);
  assert.deepEqual(parseJupiterCandles(null), []);
});

test("fetchJupiterCandles: interval mapping + 429 retry + honest []", async () => {
  const urls: string[] = [];
  let calls = 0;
  const flaky = (async (url: string) => {
    urls.push(String(url)); calls += 1;
    if (calls === 1) return new Response("rate", { status: 429 });
    return Response.json({ candles: [
      { time: 100, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
      { time: 200, open: 1.5, high: 2, low: 1, close: 1.8, volume: 10 },
    ] });
  }) as typeof fetch;
  const got = await fetchJupiterCandles(MINT, "4h", flaky);
  assert.equal(got.length, 2);
  assert.ok(urls[0]!.includes("datapi.jup.ag/v2/charts/"));
  assert.ok(urls[0]!.includes("interval=4_HOUR"));
  const down = (async () => new Response("no", { status: 404 })) as typeof fetch;
  assert.deepEqual(await fetchJupiterCandles(MINT, "1h", down), []);
});
