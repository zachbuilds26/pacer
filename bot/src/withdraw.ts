/**
 * Withdrawals (PROJECT_PLAN.md §2/§4): USDC + SOL from the bot trading
 * wallet to an address the user entered and confirmed in chat.
 *
 * @solana/spl-token still peers web3.js v1 while we run v3, so the SPL
 * instructions are hand-built here (Associated Token Account create-
 * idempotent + Token transferChecked) and unit-tested byte-for-byte
 * against the known instruction layouts.
 *
 * Safety invariants, same as the trade executor:
 * - One confirm tap = one transfer (idempotency key + in-flight map).
 * - Once a send is attempted, an unknown outcome never auto-retries.
 * - Key decrypted only in memory at signing, wiped after, never logged.
 * - Rate limited per user; every outcome audit-logged.
 */
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { USDC_MINT } from "./config.js";
import { decryptSecret } from "./crypto.js";
import { isValidSolanaAddress } from "./leaders.js";
import type { Store, WithdrawAsset, WithdrawalRecord } from "./store.js";
import {
  balancesBaseUnits,
  getBalances,
  withRpcTimeout,
  type Balances,
} from "./wallet.js";
import { withUserMoneyLock } from "./lock.js";
import { solscanTxUrl } from "./execute.js";

export { solscanTxUrl };

export const TOKEN_PROGRAM_ID = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
);
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
export const USDC_DECIMALS = 6;
export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Base network fee per signature, lamports. */
export const NETWORK_FEE_LAMPORTS = 5_000n;
/** Rent-exempt minimum for a token account, lamports (~0.00204 SOL). */
export const ATA_RENT_LAMPORTS = 2_039_280n;
/**
 * Buffer kept back on "withdraw all SOL" so the wallet can still pay
 * network fees afterwards. Explicit in the confirmation screen.
 */
export const SOL_ALL_BUFFER_LAMPORTS = 1_000_000n; // 0.001 SOL

export async function associatedTokenAddress(
  owner: PublicKey,
  mint: PublicKey,
): Promise<PublicKey> {
  const [address] = await PublicKey.findProgramAddress(
    [owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  return address;
}

/** ATA create-idempotent instruction (data = [1]). Safe if ATA exists. */
export function createAtaIdempotentInstruction(input: {
  payer: PublicKey;
  ata: PublicKey;
  owner: PublicKey;
  mint: PublicKey;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: input.payer, isSigner: true, isWritable: true },
      { pubkey: input.ata, isSigner: false, isWritable: true },
      { pubkey: input.owner, isSigner: false, isWritable: false },
      { pubkey: input.mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

/** SPL Token transferChecked (data = [12, amount u64 LE, decimals]). */
export function transferCheckedInstruction(input: {
  source: PublicKey;
  mint: PublicKey;
  destination: PublicKey;
  authority: PublicKey;
  amountBaseUnits: bigint;
  decimals: number;
}): TransactionInstruction {
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(input.amountBaseUnits, 1);
  data[9] = input.decimals;
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: input.source, isSigner: false, isWritable: true },
      { pubkey: input.mint, isSigner: false, isWritable: false },
      { pubkey: input.destination, isSigner: false, isWritable: true },
      { pubkey: input.authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

/* ------------------------- Amount parsing ---------------------------- */

/**
 * Parse a user-typed amount ("25", "25.5", "0.02") into base units.
 * Returns null for anything invalid, zero, negative, or with more
 * decimals than the asset supports. No floats: string math only.
 */
export function parseAmountToBaseUnits(
  raw: string,
  decimals: number,
): bigint | null {
  const cleaned = raw.trim().replace(/^\$/, "");
  if (cleaned.length > 32) return null;
  // Commas only as proper thousands separators ("1,000.50", not "1,0,0").
  if (cleaned.includes(",") && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(cleaned)) {
    return null;
  }
  const text = cleaned.replace(/,/g, "");
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const whole = match[1]!;
  const frac = match[2] ?? "";
  if (frac.length > decimals) return null;
  const base =
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(frac.padEnd(decimals, "0") || "0");
  return base > 0n ? base : null;
}

export function formatBaseUnits(base: bigint, decimals: number): string {
  if (base < 0n) return "-" + formatBaseUnits(-base, decimals);
  const divisor = 10n ** BigInt(decimals);
  const whole = base / divisor;
  const frac = (base % divisor).toString().padStart(decimals, "0");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole.toString();
}

export function assetDecimals(asset: WithdrawAsset): number {
  return asset === "USDC" ? USDC_DECIMALS : 9;
}

/* ------------------------------ Executor ----------------------------- */

export type WithdrawResult =
  | {
      ok: true;
      withdrawal: WithdrawalRecord;
      signature: string;
      alreadyDone: boolean;
    }
  | {
      ok: false;
      reason: string;
      code:
        | "precheck"
        | "rate_limited"
        | "failed"
        | "unknown_outcome"
        | "already_handled";
    };

/** Minimal RPC surface, injectable for tests. */
export type LatestBlockhash = Awaited<
  ReturnType<Connection["getLatestBlockhash"]>
>;

export interface WithdrawRpc {
  getLatestBlockhash(): Promise<LatestBlockhash>;
  sendRawTransaction(raw: Buffer): Promise<string>;
  confirmTransaction(input: {
    signature: string;
    blockhash: LatestBlockhash["blockhash"];
    lastValidBlockHeight: LatestBlockhash["lastValidBlockHeight"];
  }): Promise<{ value: { err: unknown } }>;
  accountExists(pubkey: PublicKey): Promise<boolean>;
  /** Owner program of an account, or null if it doesn't exist. */
  accountOwner?(pubkey: PublicKey): Promise<string | null>;
}

export function connectionRpc(connection: Connection): WithdrawRpc {
  return {
    getLatestBlockhash: () =>
      withRpcTimeout(connection.getLatestBlockhash("confirmed")),
    // No timeout wrapper on send: a slow send must not be misread as
    // "not sent". Confirm has its own blockhash-expiry semantics.
    sendRawTransaction: (raw) =>
      connection.sendRawTransaction(raw, { preflightCommitment: "confirmed" }),
    confirmTransaction: (input) =>
      connection.confirmTransaction(input, "confirmed"),
    accountExists: async (pubkey) =>
      (await withRpcTimeout(connection.getAccountInfo(pubkey))) !== null,
    accountOwner: async (pubkey) => {
      const info = await withRpcTimeout(connection.getAccountInfo(pubkey));
      return info ? info.owner.toBase58() : null;
    },
  };
}

export interface WithdrawDeps {
  store: Store;
  masterKey: Buffer;
  maxPerHour: number;
  connection?: Connection;
  rpc?: WithdrawRpc;
  getBalancesFn?: (pubkey: string) => Promise<Balances>;
  now?: () => Date;
}

export class WithdrawExecutor {
  private readonly deps: WithdrawDeps;
  private readonly inFlight = new Map<string, Promise<WithdrawResult>>();

  constructor(deps: WithdrawDeps) {
    this.deps = deps;
  }

  private rpc(): WithdrawRpc {
    if (this.deps.rpc) return this.deps.rpc;
    if (!this.deps.connection) throw new Error("No RPC connection configured.");
    return connectionRpc(this.deps.connection);
  }

  private balances(pubkey: string): Promise<Balances> {
    if (this.deps.getBalancesFn) return this.deps.getBalancesFn(pubkey);
    if (!this.deps.connection) {
      return Promise.reject(new Error("No RPC connection configured."));
    }
    return getBalances(this.deps.connection, pubkey);
  }

  /**
   * Execute one confirmed withdrawal. `intentId` is generated when the
   * confirmation screen is shown, so double-tapping Confirm (or tapping
   * again after a restart) collapses to a single transfer.
   */
  async execute(input: {
    userTelegramId: string;
    asset: WithdrawAsset;
    amountBaseUnits: bigint;
    destination: string;
    intentId: string;
  }): Promise<WithdrawResult> {
    const key = `withdraw:${input.intentId}:${input.userTelegramId}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = withUserMoneyLock(input.userTelegramId, () =>
      this.executeInner(input, key),
    ).finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  private async executeInner(
    input: {
      userTelegramId: string;
      asset: WithdrawAsset;
      amountBaseUnits: bigint;
      destination: string;
      intentId: string;
    },
    idempotencyKey: string,
  ): Promise<WithdrawResult> {
    const { store } = this.deps;
    const now = (this.deps.now ?? (() => new Date()))();

    if (!isValidSolanaAddress(input.destination)) {
      return {
        ok: false,
        code: "precheck",
        reason: "That destination isn't a valid Solana address. Nothing was sent.",
      };
    }
    if (input.amountBaseUnits <= 0n) {
      return { ok: false, code: "precheck", reason: "Amount must be above zero." };
    }
    if (input.amountBaseUnits > 18_446_744_073_709_551_615n) {
      return {
        ok: false,
        code: "precheck",
        reason: "That amount is too large. Nothing was sent.",
      };
    }
    if (
      input.destination === USDC_MINT ||
      input.destination === TOKEN_PROGRAM_ID.toBase58() ||
      input.destination === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58() ||
      input.destination === SystemProgram.programId.toBase58()
    ) {
      return {
        ok: false,
        code: "precheck",
        reason:
          "That address is a Solana program/token address, not a wallet — " +
          "sending there would lose the money. Paste your Phantom wallet " +
          "address instead. Nothing was sent.",
      };
    }

    const wallet = await store.getWalletByUser(input.userTelegramId);
    if (!wallet) {
      return {
        ok: false,
        code: "precheck",
        reason: "You don't have a Pacer wallet yet — send /start first.",
      };
    }
    if (input.destination === wallet.pubkey) {
      return {
        ok: false,
        code: "precheck",
        reason:
          "That's your own Pacer wallet address — withdrawing to yourself does nothing. Paste your Phantom (or other) wallet address instead.",
      };
    }

    // Already done / in progress under this intent? Never send twice.
    const prior = await store.getWithdrawalByIdempotencyKey(idempotencyKey);
    if (prior?.status === "confirmed" && prior.txSignature) {
      return {
        ok: true,
        withdrawal: prior,
        signature: prior.txSignature,
        alreadyDone: true,
      };
    }
    if (prior?.status === "submitted") {
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          "This withdrawal is already being processed" +
          (prior.txSignature
            ? ` — check it on Solscan: ${solscanTxUrl(prior.txSignature)}`
            : ". Check /wallet in a moment before trying again."),
      };
    }

    // Rate limit counts new intents only (retries of a failed intent
    // reuse their row and don't burn quota).
    if (!prior) {
      const since = new Date(now.getTime() - 60 * 60 * 1000);
      const recent = await store.countWithdrawalsSince(
        input.userTelegramId,
        since,
      );
      if (recent >= this.deps.maxPerHour) {
        return {
          ok: false,
          code: "rate_limited",
          reason: `Withdrawal limit reached (${this.deps.maxPerHour} per hour) — this protects your wallet if your Telegram is ever compromised. Try again in a bit.`,
        };
      }
    }

    let balances: Balances;
    try {
      balances = await this.balances(wallet.pubkey);
    } catch {
      return {
        ok: false,
        code: "precheck",
        reason:
          "Couldn't check your balance right now (network hiccup). Nothing was sent — try again in a moment.",
      };
    }

    const { lamports: solLamports, usdcBaseUnits: usdcBase } =
      balancesBaseUnits(balances);
    if (input.asset === "USDC" && usdcBase < input.amountBaseUnits) {
      return {
        ok: false,
        code: "precheck",
        reason: `Not enough USDC: you have $${balances.usdc.toFixed(2)}. Nothing was sent.`,
      };
    }
    if (
      input.asset === "SOL" &&
      solLamports < input.amountBaseUnits + NETWORK_FEE_LAMPORTS
    ) {
      return {
        ok: false,
        code: "precheck",
        reason:
          `Not enough SOL for that amount plus the network fee ` +
          `(you have ${balances.sol.toFixed(4)} SOL). ` +
          "Use “All” and Pacer keeps a small 0.001 SOL buffer back. Nothing was sent.",
      };
    }

    const { withdrawal, created: withdrawalCreated } =
      await store.createWithdrawal({
      userTelegramId: input.userTelegramId,
      asset: input.asset,
      amountBaseUnits: input.amountBaseUnits.toString(),
      destination: input.destination,
      idempotencyKey,
    });
    if (withdrawal.status === "confirmed" && withdrawal.txSignature) {
      return {
        ok: true,
        withdrawal,
        signature: withdrawal.txSignature,
        alreadyDone: true,
      };
    }
    if (withdrawal.userTelegramId !== input.userTelegramId) {
      return {
        ok: false,
        code: "already_handled",
        reason: "Already handled — check /wallet.",
      };
    }
    if (
      withdrawal.status === "submitted" ||
      (withdrawal.status === "pending" && !withdrawalCreated)
    ) {
      return {
        ok: false,
        code: "unknown_outcome",
        reason: "This withdrawal is already being processed. Check /wallet in a moment.",
      };
    }

    const fail = async (
      reason: string,
      code: "precheck" | "failed" | "unknown_outcome",
    ): Promise<WithdrawResult> => {
      if (code !== "unknown_outcome") {
        await store.updateWithdrawal(withdrawal.id, {
          status: "failed",
          error: reason,
        });
      }
      await store
        .recordEvent(input.userTelegramId, "withdrawal_failed", {
          asset: input.asset,
          amountBaseUnits: input.amountBaseUnits.toString(),
          destination: input.destination,
          code,
        })
        .catch(() => {});
      return { ok: false, code, reason };
    };

    // Pasting a token-account address instead of a wallet address
    // would strand USDC in an ATA-of-ATA. Detect and refuse.
    const rpc = this.rpc();
    if (rpc.accountOwner) {
      const owner = await rpc
        .accountOwner(new PublicKey(input.destination))
        .catch(() => null);
      if (owner === TOKEN_PROGRAM_ID.toBase58()) {
        return fail(
          "That address is a token account, not a wallet address — " +
            "sending there could strand the money. Paste your Phantom " +
            "wallet address (Receive → copy) instead. Nothing was sent.",
          "precheck",
        );
      }
    }

    // Build instructions.
    const from = new PublicKey(wallet.pubkey);
    const to = new PublicKey(input.destination);
    const instructions: TransactionInstruction[] = [];
    try {
      if (input.asset === "SOL") {
        instructions.push(
          SystemProgram.transfer({
            fromPubkey: from,
            toPubkey: to,
            lamports: input.amountBaseUnits,
          }),
        );
      } else {
        const mint = new PublicKey(USDC_MINT);
        const sourceAta = await associatedTokenAddress(from, mint);
        const destAta = await associatedTokenAddress(to, mint);
        const destExists = await this.rpc()
          .accountExists(destAta)
          .catch(() => true); // assume exists; create-idempotent is safe either way
        if (!destExists) {
          if (solLamports < NETWORK_FEE_LAMPORTS + ATA_RENT_LAMPORTS) {
            return fail(
              "The destination wallet has never held USDC, so Pacer must create its USDC account first (about 0.002 SOL rent + fee). " +
                `Your wallet has ${balances.sol.toFixed(4)} SOL — top up a little SOL, then try again. Nothing was sent.`,
              "precheck",
            );
          }
          instructions.push(
            createAtaIdempotentInstruction({
              payer: from,
              ata: destAta,
              owner: to,
              mint,
            }),
          );
        } else if (solLamports < NETWORK_FEE_LAMPORTS) {
          return fail(
            "Your wallet needs a tiny bit of SOL for the network fee. Top up SOL, then try again. Nothing was sent.",
            "precheck",
          );
        }
        instructions.push(
          transferCheckedInstruction({
            source: sourceAta,
            mint,
            destination: destAta,
            authority: from,
            amountBaseUnits: input.amountBaseUnits,
            decimals: USDC_DECIMALS,
          }),
        );
      }
    } catch {
      return fail(
        "Couldn't prepare this withdrawal. Nothing was sent — try again.",
        "failed",
      );
    }

    let blockhash: LatestBlockhash["blockhash"];
    let lastValidBlockHeight: LatestBlockhash["lastValidBlockHeight"];
    try {
      ({ blockhash, lastValidBlockHeight } =
        await this.rpc().getLatestBlockhash());
    } catch {
      return fail(
        "Solana network is unreachable right now. Nothing was sent — try again in a moment.",
        "failed",
      );
    }

    let raw: Buffer;
    let signedSignature: string;
    const secret = decryptSecret(wallet.encryptedSecret, this.deps.masterKey, wallet.pubkey);
    try {
      const keypair = await Keypair.fromSecretKey(secret);
      if (keypair.publicKey.toBase58() !== wallet.pubkey) {
        throw new Error("Wallet key does not match its public key.");
      }
      const tx = new Transaction();
      tx.add(...instructions);
      tx.recentBlockhash = blockhash;
      tx.feePayer = from;
      await tx.sign(keypair); // web3.js v3: sign/serialize are async
      if (!tx.signature) throw new Error("Unsigned withdrawal.");
      signedSignature = base58Encode(tx.signature);
      raw = Buffer.from(await tx.serialize());
    } catch {
      return fail(
        "Couldn't sign this withdrawal on our side. Nothing was sent — try again, and tell us if it keeps happening.",
        "failed",
      );
    } finally {
      secret.fill(0);
    }

    // Persist the signed signature BEFORE sending.
    await store.updateWithdrawal(withdrawal.id, {
      status: "submitted",
      txSignature: signedSignature,
      signedTxSignature: signedSignature,
    });

    let signature: string;
    try {
      signature = await this.rpc().sendRawTransaction(raw);
      if (signature !== signedSignature) {
        throw new Error("send signature mismatch");
      }
    } catch (err) {
      // A preflight/simulation rejection means the tx definitely did
      // not land — safe to mark failed and let the user retry. Anything
      // else (network drop after send) is unknown: never auto-retry.
      const message = err instanceof Error ? err.message : "";
      if (/simulation failed|preflight/i.test(message)) {
        return fail(
          "The network rejected this withdrawal before it went through (simulation failed). Nothing was sent — check the address/amount and try again.",
          "failed",
        );
      }
      await store
        .recordEvent(input.userTelegramId, "withdrawal_unknown_outcome", {
          asset: input.asset,
          amountBaseUnits: input.amountBaseUnits.toString(),
          destination: input.destination,
        })
        .catch(() => {});
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          "The withdrawal was sent but confirmation didn't come back, so we won't retry it automatically (that could send twice). Check /wallet balance in a minute — if it didn't move, start a fresh withdrawal.",
      };
    }

    try {
      const confirmation = await this.rpc().confirmTransaction({
        signature,
        blockhash,
        lastValidBlockHeight,
      });
      if (confirmation.value.err) {
        return fail(
          `The withdrawal failed on-chain. Check the transaction: ${solscanTxUrl(signature)}`,
          "failed",
        );
      }
    } catch {
      // Sent and signed, confirmation timed out: outcome unknown.
      await store
        .recordEvent(input.userTelegramId, "withdrawal_unknown_outcome", {
          asset: input.asset,
          amountBaseUnits: input.amountBaseUnits.toString(),
          destination: input.destination,
          txSignature: signature,
        })
        .catch(() => {});
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          `Withdrawal sent, confirmation is taking long. Check it here before doing anything else: ${solscanTxUrl(signature)}`,
      };
    }

    const confirmed = await store.updateWithdrawal(withdrawal.id, {
      status: "confirmed",
      txSignature: signature,
      error: null,
    });
    await store
      .recordEvent(input.userTelegramId, "withdrawal_confirmed", {
        asset: input.asset,
        amountBaseUnits: input.amountBaseUnits.toString(),
        destination: input.destination,
        txSignature: signature,
      })
      .catch(() => {});
    return {
      ok: true,
      withdrawal: confirmed ?? withdrawal,
      signature,
      alreadyDone: false,
    };
  }
}

/* --------------------------- Base58 (export) -------------------------- */

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58-encode bytes (Phantom private-key import format). */
export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    if (!(zeros === bytes.length && i === 0 && digits[i] === 0)) {
      out += BASE58_ALPHABET[digits[i]!]!;
    }
  }
  return out;
}
