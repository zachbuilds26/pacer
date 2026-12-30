/**
 * Trading wallets (PROJECT_PLAN.md §4).
 *
 * One fresh Solana keypair per user, generated server-side. Only the
 * AES-256-GCM encrypted secret is stored. We never import a user's main
 * wallet key and never ask for seed phrases.
 */
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { USDC_MINT } from "./config.js";
import { encryptSecret } from "./crypto.js";
import type { Store } from "./store.js";

export interface EnsuredWallet {
  pubkey: string;
  /** True when this call created the wallet (first /start). */
  created: boolean;
}

export async function ensureWallet(
  store: Store,
  masterKey: Buffer,
  telegramId: string,
): Promise<EnsuredWallet> {
  const existing = await store.getWalletByUser(telegramId);
  if (existing) {
    return { pubkey: existing.pubkey, created: false };
  }
  const keypair = await Keypair.generate();
  const encryptedSecret = encryptSecret(
    Buffer.from(keypair.secretKey),
    masterKey,
    keypair.publicKey.toBase58(),
  );
  try {
    const wallet = await store.createWallet(
      telegramId,
      keypair.publicKey.toBase58(),
      encryptedSecret,
    );
    return { pubkey: wallet.pubkey, created: true };
  } catch {
    // A parallel /start may have created the wallet first. Prefer the
    // stored one so the user always sees a single deposit address.
    const raced = await store.getWalletByUser(telegramId);
    if (raced) {
      return { pubkey: raced.pubkey, created: false };
    }
    throw new Error("Could not create wallet. Please try /start again.");
  }
}

export interface Balances {
  /** Display values (floats are fine for display, never for decisions). */
  sol: number;
  usdc: number;
  /** Exact base units for money decisions. Always set by getBalances;
   * optional only so tests can inject display balances. */
  lamports?: bigint;
  usdcBaseUnits?: bigint;
}

/** Exact base units from a Balances value, deriving from the display
 * floats only when exact values weren't provided (test injection). */
export function balancesBaseUnits(b: Balances): {
  lamports: bigint;
  usdcBaseUnits: bigint;
} {
  return {
    lamports: b.lamports ?? BigInt(Math.round(b.sol * 1e9)),
    usdcBaseUnits:
      b.usdcBaseUnits ?? BigInt(Math.round(b.usdc * 1_000_000)),
  };
}

const RPC_TIMEOUT_MS = 15_000;

/** Bound an RPC call so a hung endpoint can't hang a user flow forever.
 * The underlying request may still finish; the caller just stops waiting. */
export function withRpcTimeout<T>(
  promise: Promise<T>,
  ms = RPC_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("RPC timed out.")), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function getBalances(
  connection: Connection,
  pubkey: string,
): Promise<Balances> {
  const owner = new PublicKey(pubkey);
  const [lamportsRaw, tokenAccounts] = await withRpcTimeout(
    Promise.all([
      connection.getBalance(owner),
      connection.getParsedTokenAccountsByOwner(owner, {
        mint: new PublicKey(USDC_MINT),
      }),
    ]),
  );
  const lamports = BigInt(lamportsRaw);
  let usdcBaseUnits = 0n;
  for (const { account } of tokenAccounts.value) {
    // Exact base-unit string — never the float uiAmount.
    const amount = account.data.parsed?.info?.tokenAmount?.amount;
    if (typeof amount === "string" && /^\d+$/.test(amount)) {
      usdcBaseUnits += BigInt(amount);
    }
  }
  return {
    sol: Number(lamports) / 1_000_000_000,
    usdc: Number(usdcBaseUnits) / 1_000_000,
    lamports,
    usdcBaseUnits,
  };
}

/** Exact token balance (base units) across all accounts for a mint. */
export async function getTokenBalanceBaseUnits(
  connection: Connection,
  ownerPubkey: string,
  mint: string,
): Promise<bigint> {
  const accounts = await withRpcTimeout(
    connection.getParsedTokenAccountsByOwner(new PublicKey(ownerPubkey), {
      mint: new PublicKey(mint),
    }),
  );
  let total = 0n;
  for (const { account } of accounts.value) {
    const amount = account.data.parsed?.info?.tokenAmount?.amount;
    if (typeof amount === "string" && /^\d+$/.test(amount)) {
      total += BigInt(amount);
    }
  }
  return total;
}

/** Mint decimals from chain, or null when unreadable. */
export async function getMintDecimals(
  connection: Connection,
  mint: string,
): Promise<number | null> {
  try {
    const supply = await withRpcTimeout(
      connection.getTokenSupply(new PublicKey(mint)),
    );
    const decimals = supply.value.decimals;
    return Number.isInteger(decimals) && decimals >= 0 && decimals <= 18
      ? decimals
      : null;
  } catch {
    return null;
  }
}
