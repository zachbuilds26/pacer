/**
 * Helius webhook registration payload (leader watcher, plan §6).
 *
 * One enhanced webhook watches every seed leader address and POSTs
 * SWAP events to the bot's /webhooks/helius route. Helius sends the
 * authHeader value back as the Authorization header on every delivery;
 * index.ts constant-time compares it against HELIUS_WEBHOOK_SECRET.
 *
 * Docs: https://www.helius.dev/docs/api-reference/webhooks
 * (POST https://mainnet.helius-rpc.com/v0/webhooks?api-key=...)
 */
import { isValidSolanaAddress } from "./leaders.js";

export interface HeliusWebhookPayload {
  webhookURL: string;
  transactionTypes: string[];
  accountAddresses: string[];
  webhookType: "enhanced";
  txnStatus: "success";
  authHeader: string;
}

/**
 * Accept the deployed base URL (https://app.up.railway.app), the
 * Telegram webhook URL (.../webhook), or the full Helius route
 * (.../webhooks/helius) and normalize to the Helius route.
 */
export function heliusWebhookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(
      "WEBHOOK_URL is not a valid URL. Use your deployed bot URL, " +
        "e.g. https://your-app.up.railway.app",
    );
  }
  if (url.protocol !== "https:") {
    throw new Error("WEBHOOK_URL must be https (Helius requires it).");
  }
  if (url.pathname.endsWith("/webhooks/helius")) {
    return url.origin + "/webhooks/helius";
  }
  // Base URL or Telegram /webhook URL both normalize to the Helius route.
  return url.origin + "/webhooks/helius";
}

export function buildHeliusWebhookPayload(input: {
  webhookUrl: string;
  addresses: string[];
  authHeader: string;
}): HeliusWebhookPayload {
  const addresses = [...new Set(input.addresses.map((a) => a.trim()))].filter(
    Boolean,
  );
  if (addresses.length === 0) {
    throw new Error("No leader addresses to watch (seed file empty?).");
  }
  const bad = addresses.filter((a) => !isValidSolanaAddress(a));
  if (bad.length > 0) {
    throw new Error(
      `Invalid Solana address(es) in seed file: ${bad
        .map((a) => a.slice(0, 12) + "…")
        .join(", ")}`,
    );
  }
  if (!input.authHeader || input.authHeader.length < 16) {
    throw new Error(
      "HELIUS_WEBHOOK_SECRET is missing or too short. Generate one: " +
        "openssl rand -hex 32 — and set the same value in Railway.",
    );
  }
  return {
    webhookURL: heliusWebhookUrl(input.webhookUrl),
    transactionTypes: ["SWAP"],
    accountAddresses: addresses,
    webhookType: "enhanced",
    txnStatus: "success",
    authHeader: input.authHeader,
  };
}

/** Payload copy safe to print: secret redacted, addresses counted. */
export function redactHeliusPayload(
  payload: HeliusWebhookPayload,
): Record<string, unknown> {
  return {
    ...payload,
    authHeader: "<redacted: HELIUS_WEBHOOK_SECRET>",
    accountAddresses: payload.accountAddresses,
  };
}

export interface HeliusSyncResult {
  ok: boolean;
  webhookId: string | null;
  addressCount: number;
  reason: string | null;
}

/**
 * Sync the Helius webhook's accountAddresses to seed + manually
 * followed wallets, so a wallet a user follows by hand is actually
 * watched (previously only seed leaders were registered and manual
 * follows silently never alerted). Discovers our webhook via the list
 * API (matched by URL), then PUTs the full address set. Best-effort:
 * never throws, returns a reason the caller logs. Does not create a
 * webhook — initial registration stays with scripts/register-helius.ts.
 */
export async function syncHeliusWebhookAddresses(input: {
  apiKey: string;
  webhookUrl: string;
  authHeader: string;
  addresses: string[];
  fetchImpl?: typeof fetch;
}): Promise<HeliusSyncResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const fail = (reason: string): HeliusSyncResult => ({
    ok: false,
    webhookId: null,
    addressCount: 0,
    reason,
  });
  let payload: HeliusWebhookPayload;
  try {
    payload = buildHeliusWebhookPayload({
      webhookUrl: input.webhookUrl,
      addresses: input.addresses,
      authHeader: input.authHeader,
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : "invalid payload");
  }
  const base = "https://mainnet.helius-rpc.com/v0/webhooks";
  const key = encodeURIComponent(input.apiKey);
  try {
    const listRes = await fetchImpl(`${base}?api-key=${key}`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!listRes.ok) return fail(`list webhooks HTTP ${listRes.status}`);
    const list: unknown = await listRes.json().catch(() => null);
    const hooks = Array.isArray(list) ? list : [];
    const ours = hooks.find(
      (h): h is { webhookID: string; webhookURL: string } =>
        !!h &&
        typeof h === "object" &&
        typeof (h as { webhookID?: unknown }).webhookID === "string" &&
        (h as { webhookURL?: unknown }).webhookURL === payload.webhookURL,
    );
    if (!ours) {
      return fail(
        "no Helius webhook found for this URL — register one first (scripts/register-helius.ts)",
      );
    }
    const putRes = await fetchImpl(
      `${base}/${encodeURIComponent(ours.webhookID)}?api-key=${key}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!putRes.ok) return fail(`update webhook HTTP ${putRes.status}`);
    return {
      ok: true,
      webhookId: ours.webhookID,
      addressCount: payload.accountAddresses.length,
      reason: null,
    };
  } catch (err) {
    return fail(
      `sync failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
    );
  }
}
