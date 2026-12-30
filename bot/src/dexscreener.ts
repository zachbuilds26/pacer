/**
 * DexScreener token enrichment (PROJECT_PLAN.md §3): symbol, liquidity,
 * price and market cap for copy alerts. Free public API, no key.
 *
 * Enrichment is best-effort: any failure returns null and the alert goes
 * out with the mint address only. It must never block or crash an alert.
 */

export interface TokenInfo {
  mint: string;
  symbol: string | null;
  name: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  marketCapUsd: number | null;
  /** 24h price change percent, when DexScreener reports it. */
  priceChange24hPct: number | null;
  /** Pool creation time (ms epoch), when DexScreener reports it. */
  pairCreatedAtMs: number | null;
  /** 24h traded volume USD, when DexScreener reports it. */
  volume24hUsd: number | null;
  /** Top pool/pair address, for candle fallback without a pools call. */
  pairAddress?: string | null;
}

interface DexPair {
  chainId?: string;
  pairAddress?: string;
  baseToken?: { address?: string; symbol?: string; name?: string };
  priceUsd?: string;
  liquidity?: { usd?: number };
  marketCap?: number;
  fdv?: number;
  priceChange?: { h24?: number };
  pairCreatedAt?: number;
  volume?: { h24?: number };
}

/** Pure parser — unit-tested with fixtures, no live calls in tests. */
export function parseDexScreenerResponse(
  json: unknown,
  mint: string,
): TokenInfo | null {
  const pairs = (json as { pairs?: unknown })?.pairs;
  if (!Array.isArray(pairs) || pairs.length === 0) return null;

  const candidates = (pairs as DexPair[]).filter(
    (p) =>
      p &&
      (p.chainId === undefined || p.chainId === "solana") &&
      p.baseToken?.address === mint,
  );
  if (candidates.length === 0) return null;

  const best = candidates.reduce((a, b) =>
    (b.liquidity?.usd ?? 0) > (a.liquidity?.usd ?? 0) ? b : a,
  );
  const price = best.priceUsd ? Number(best.priceUsd) : NaN;
  const positive = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
  return {
    mint,
    symbol:
      typeof best.baseToken?.symbol === "string"
        ? best.baseToken.symbol.slice(0, 64)
        : null,
    name:
      typeof best.baseToken?.name === "string"
        ? best.baseToken.name.slice(0, 128)
        : null,
    priceUsd: Number.isFinite(price) && price > 0 ? price : null,
    liquidityUsd: positive(best.liquidity?.usd),
    marketCapUsd: positive(best.marketCap) ?? positive(best.fdv),
    priceChange24hPct:
      typeof best.priceChange?.h24 === "number" &&
      Number.isFinite(best.priceChange.h24)
        ? best.priceChange.h24
        : null,
    // Guarded: absent/malformed = null (unknown), never guessed.
    pairCreatedAtMs:
      typeof best.pairCreatedAt === "number" &&
      Number.isFinite(best.pairCreatedAt) &&
      best.pairCreatedAt > 0
        ? best.pairCreatedAt
        : null,
    volume24hUsd: positive(best.volume?.h24),
    pairAddress:
      typeof best.pairAddress === "string" && best.pairAddress.length >= 32
        ? best.pairAddress
        : null,
  };
}

export type TokenEnricher = (mint: string) => Promise<TokenInfo | null>;

const CACHE_TTL_MS = 60_000;
const FAILURE_CACHE_TTL_MS = 5_000;

export function createDexScreenerEnricher(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 4_000,
): TokenEnricher {
  const cache = new Map<string, { at: number; info: TokenInfo | null }>();
  const inFlight = new Map<string, Promise<TokenInfo | null>>();
  return async (mint: string): Promise<TokenInfo | null> => {
    const cached = cache.get(mint);
    if (cached) {
      const ttl = cached.info ? CACHE_TTL_MS : FAILURE_CACHE_TTL_MS;
      if (Date.now() - cached.at < ttl) return cached.info;
    }
    const pending = inFlight.get(mint);
    if (pending) return pending;
    const run = (async (): Promise<TokenInfo | null> => {
      let info: TokenInfo | null = null;
      try {
        const res = await fetchImpl(
          `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`,
          { signal: AbortSignal.timeout(timeoutMs) },
        );
        if (res.ok) info = parseDexScreenerResponse(await res.json(), mint);
      } catch {
        info = null; // best-effort only
      }
      if (cache.size >= 500 && !cache.has(mint)) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(mint, { at: Date.now(), info });
      return info;
    })();
    inFlight.set(mint, run);
    try { return await run; } finally { inFlight.delete(mint); }
  };
}
