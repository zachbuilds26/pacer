/**
 * Vibed white-label trading terminal client (PROJECT_PLAN.md §6).
 *
 * API verified against https://vibed.cards/llms.txt on 2026-12-27:
 * base https://vibed.cards/api/v1/terminal, header `x-vibed-key: pk_term_…`.
 * Buys pay USDC ($1–$10,000), sells pay out USDC. The fee percentage is set
 * in the Vibed partner panel — this code only displays the fees the API
 * quotes, it never assumes a rate.
 *
 * The publishable key is kept server-side in VIBED_TERMINAL_KEY. When it is
 * absent, no client is created and the bot honestly says trading isn't
 * switched on yet.
 */

export interface VibedQuote {
  /** Base-unit string of what goes in (USDC for buys, tokens for sells). */
  amountIn: string;
  /** Base-unit string of what comes out (tokens for buys, USDC for sells). */
  amountOut: string;
  minAmountOut: string | null;
  /** Total fee in USDC base units (6 decimals), when quoted. */
  feeOut: string | null;
  /** Our (Pacer's) share of the fee, USDC base units, when quoted. */
  partnerFee: string | null;
  route: unknown;
}

export interface VibedBuild {
  /** Unsigned transaction, base64. Sign WITHOUT modifying it. */
  transaction: string;
  fingerprint: string;
  quote: VibedQuote | null;
}

export interface VibedToken {
  mint: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  priceUsd: number | null;
  mcapUsd: number | null;
}

export type TradeRequest =
  | { wallet: string; mint: string; side: "buy"; usd: number }
  | { wallet: string; mint: string; side: "sell"; amount: string };

/** Error with a message safe to show the user in plain words. */
export class VibedError extends Error {
  readonly status: number | null;
  /** True when retrying the same action later could succeed. */
  readonly retryable: boolean;

  constructor(message: string, status: number | null = null, retryable = true) {
    super(message);
    this.name = "VibedError";
    this.status = status;
    this.retryable = retryable;
  }
}

export interface VibedCandle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
}

export interface VibedClient {
  quote(req: TradeRequest): Promise<VibedQuote>;
  build(req: TradeRequest): Promise<VibedBuild>;
  submit(input: {
    wallet: string;
    mint: string;
    signedTransaction: string;
    fingerprint: string;
  }): Promise<{ signature: string }>;
  token(mint: string): Promise<VibedToken | null>;
  /** Chart candles, oldest first; [] when unavailable. tf: 1m|5m|15m|1h|4h|1D. */
  candles(mint: string, tf: string): Promise<VibedCandle[]>;
}

function asBaseUnitString(value: unknown): string | null {
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  // Numbers above the safe-integer range would silently lose base
  // units — reject them; the API should send strings for big amounts.
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  ) {
    return String(value);
  }
  return null;
}

function parseQuote(raw: unknown): VibedQuote | null {
  if (!raw || typeof raw !== "object") return null;
  const q = raw as Record<string, unknown>;
  const amountIn = asBaseUnitString(q.amountIn);
  const amountOut = asBaseUnitString(q.amountOut);
  if (amountIn === null || amountOut === null) return null;
  if (BigInt(amountIn) <= 0n || BigInt(amountOut) <= 0n) return null;
  return {
    amountIn,
    amountOut,
    minAmountOut: asBaseUnitString(q.minAmountOut),
    feeOut: asBaseUnitString(q.feeOut),
    partnerFee: asBaseUnitString(q.partnerFee),
    route: q.route ?? null,
  };
}

/** Turn an API error message into plain words; never leak internals. */
export function plainVibedMessage(
  raw: string | null,
  status: number,
  context: "quote" | "submit" = "quote",
): string {
  // On submit, a 429/5xx may arrive AFTER broadcast — never promise
  // "no money moved" there, or the user retries into a double trade.
  if (context === "submit") {
    // ANY submit failure may arrive after broadcast (even a 4xx from a
    // proxy): never promise "no money moved" on submit.
    if (status !== 429 && status < 500) {
      const m = (raw ?? "").toLowerCase();
      if (m.includes("insufficient") && m.includes("sol")) {
        return "Your wallet doesn't have enough SOL for the network fee. It may not have gone through — check /positions before trying again.";
      }
      if (m.includes("slippage") || m.includes("price moved") || m.includes("quote expired")) {
        return "The price moved too fast. It may not have gone through — check /positions before trying again, so you don't trade twice.";
      }
    }
    return (
      "The trading service didn't confirm this trade. It may still " +
      "have gone through — check /positions before trying again, so " +
      "you don't trade twice."
    );
  }
  const msg = (raw ?? "").toLowerCase();
  if (msg.includes("insufficient") && msg.includes("sol")) {
    return "Your wallet doesn't have enough SOL for the network fee. Top up at least 0.02 SOL and try again.";
  }
  if (msg.includes("liquidity") || msg.includes("no route") || msg.includes("not tradable")) {
    return "This token can't be traded right now (not enough liquidity). No money moved.";
  }
  if (msg.includes("insufficient")) {
    return "Not enough balance for this trade. Check /wallet and try a smaller amount.";
  }
  if (msg.includes("slippage") || msg.includes("price moved") || msg.includes("quote expired")) {
    return "The price moved too fast and the trade was stopped to protect you. No money moved — you can try again.";
  }
  if (status === 401 || status === 403) {
    return "Trading isn't switched on properly yet (terminal key problem on our side). No money moved.";
  }
  if (status === 429) {
    return "Too many trades at once. Wait a few seconds and try again. No money moved.";
  }
  if (status >= 500) {
    return "The trading service had a hiccup. No money moved — try again in a moment.";
  }
  // Never surface the API's raw message: it can contain internals we
  // don't control. Plain words only.
  return "Trade couldn't go through. No money moved — try again in a moment.";
}

export function createVibedClient(options: {
  key: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): VibedClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const base = options.baseUrl.replace(/\/$/, "");

  async function call(
    path: string,
    body?: unknown,
    retryOnce = false,
  ): Promise<unknown> {
    try {
      return await callOnce(path, body, path === "/submit" ? "submit" : "quote");
    } catch (err) {
      // Quote/token reads are idempotent: one retry with a short pause
      // rides out a transient 5xx/network blip. Build/submit never retry.
      if (
        retryOnce &&
        err instanceof VibedError &&
        (err.status === null || err.status >= 500)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return callOnce(path, body, "quote");
      }
      throw err;
    }
  }

  async function callOnce(
    path: string,
    body?: unknown,
    context: "quote" | "submit" = "quote",
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "x-vibed-key": options.key,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut =
        err instanceof Error &&
        (err.name === "TimeoutError" || err.name === "AbortError");
      throw new VibedError(
        context === "submit"
          ? "The trading service didn't confirm this trade. It may still have gone through — check /positions before trying again, so you don't trade twice."
          : timedOut
            ? "The trading service took too long to respond. No money moved — try again in a moment."
            : "The trading service didn't respond. No money moved — try again in a moment.",
        null,
        true,
      );
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch (err) {
      if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
        throw new VibedError(
          context === "submit"
            ? "The trading service didn't confirm this trade. Check /positions before trying again, so you don't trade twice."
            : "The trading service didn't respond. No money moved — try again in a moment.",
          null,
          true,
        );
      }
      json = null;
    }
    if (!res.ok) {
      const raw =
        json && typeof json === "object"
          ? ((json as { error?: { message?: unknown } }).error?.message as
              | string
              | undefined) ??
            ((json as { message?: unknown }).message as string | undefined) ??
            null
          : null;
      throw new VibedError(
        plainVibedMessage(typeof raw === "string" ? raw : null, res.status, context),
        res.status,
        res.status !== 401 && res.status !== 403,
      );
    }
    return json;
  }

  return {
    async quote(req) {
      const json = (await call("/quote", req, true)) as { quote?: unknown };
      const quote = parseQuote(json?.quote ?? json);
      if (!quote) {
        throw new VibedError(
          "The trading service sent back a quote we couldn't read. No money moved — try again.",
        );
      }
      return quote;
    },

    async build(req) {
      const json = (await call("/build", req)) as {
        transaction?: unknown;
        fingerprint?: unknown;
        quote?: unknown;
      };
      if (
        typeof json?.transaction !== "string" ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(json.transaction) ||
        json.transaction.length > 10_000 ||
        typeof json?.fingerprint !== "string" ||
        json.fingerprint.length === 0 ||
        json.fingerprint.length > 512
      ) {
        throw new VibedError(
          "The trading service couldn't build this trade. No money moved — try again.",
        );
      }
      return {
        transaction: json.transaction,
        fingerprint: json.fingerprint,
        quote: parseQuote(json.quote),
      };
    },

    async submit(input) {
      const json = (await call("/submit", {
        wallet: input.wallet,
        mint: input.mint,
        signed_transaction: input.signedTransaction,
        fingerprint: input.fingerprint,
      })) as { signature?: unknown };
      if (
        typeof json?.signature !== "string" ||
        !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(json.signature)
      ) {
        throw new VibedError(
          "The trade was sent but we didn't get a confirmation back. Check /positions before trying again, so you don't trade twice.",
        );
      }
      return { signature: json.signature };
    },

    async token(mint) {
      try {
        const json = (await call(
          `/tokens/${encodeURIComponent(mint)}`,
          undefined,
          true,
        )) as Record<string, unknown>;
        const t = (
          json && typeof json.token === "object" && json.token !== null
            ? json.token
            : json
        ) as Record<string, unknown>;
        if (!t || typeof t !== "object") return null;
        const asNumber = (v: unknown): number =>
          typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
        const price = asNumber(t.price);
        const mcap = asNumber(t.mcap);
        return {
          mint,
          symbol:
            typeof t.symbol === "string" && t.symbol.trim()
              ? t.symbol.slice(0, 64)
              : null,
          name:
            typeof t.name === "string" && t.name.trim()
              ? t.name.slice(0, 128)
              : null,
          decimals:
            typeof t.decimals === "number" &&
            Number.isInteger(t.decimals) &&
            t.decimals >= 0 &&
            t.decimals <= 18
              ? t.decimals
              : null,
          priceUsd: Number.isFinite(price) && price > 0 ? price : null,
          mcapUsd: Number.isFinite(mcap) && mcap > 0 ? mcap : null,
        };
      } catch {
        return null; // price display is best-effort
      }
    },

    async candles(mint, tf) {
      try {
        // No retry: caller races a real-data fallback in parallel,
        // a retry only adds seconds to sequential pastes.
        const json = await call(
          `/tokens/${encodeURIComponent(mint)}/candles?tf=${encodeURIComponent(tf)}`,
          undefined,
          false,
        );
        // Parsing/validation lives in chartCard.parseCandles; the
        // client only unwraps the documented {candles:[...]} shape.
        const list =
          json && typeof json === "object" && Array.isArray((json as { candles?: unknown }).candles)
            ? ((json as { candles: unknown[] }).candles)
            : [];
        return list as VibedCandle[];
      } catch (err) {
        // Best-effort for the user, but never silent server-side:
        // log status/name only (no key, no raw API message).
        console.error(
          `vibed candles failed mint=${mint} tf=${tf} ` +
            `status=${err instanceof VibedError ? err.status : "n/a"} ` +
            `err=${err instanceof Error ? err.name : "unknown"}`,
        );
        return [];
      }
    },
  };
}

/** USDC base units (6dp) string → USD number. */
export function usdcBaseUnitsToUsd(baseUnits: string | null): number | null {
  if (baseUnits === null || !/^\d+$/.test(baseUnits)) return null;
  const value = Number(BigInt(baseUnits)) / 1_000_000;
  return Number.isFinite(value) ? value : null;
}
