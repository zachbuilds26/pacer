/**
 * Register ONE Helius enhanced webhook watching every seed leader.
 *
 * Dry-run by default: prints the exact payload (secret redacted) and
 * makes NO network call. Pass --apply to actually create the webhook.
 *
 * Required env (set in your shell or Railway — never commit values):
 *   HELIUS_API_KEY        from https://dashboard.helius.dev
 *   WEBHOOK_URL           deployed bot URL, e.g.
 *                         https://your-app.up.railway.app
 *                         (the Telegram .../webhook URL also works;
 *                         the script derives .../webhooks/helius)
 *   HELIUS_WEBHOOK_SECRET openssl rand -hex 32
 *                         MUST match the value set in Railway, or the
 *                         bot will reject every delivery.
 * Optional:
 *   LEADERS_FILE          seed JSON path (default leaders.seed.json)
 *
 * Usage:
 *   npx tsx scripts/register-helius.ts           # dry run
 *   npx tsx scripts/register-helius.ts --apply   # create webhook
 *
 * Re-running with --apply creates a SECOND webhook (duplicate
 * deliveries are deduped by the bot, but Helius credits are wasted).
 * To change addresses later, edit the webhook in the Helius dashboard
 * or delete it there first. See docs/LEADERS.md.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildHeliusWebhookPayload,
  redactHeliusPayload,
} from "../src/helius.js";
import { parseSeedLeaders } from "../src/leaders.js";

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const apiKey = process.env.HELIUS_API_KEY?.trim();
  const webhookUrl = process.env.WEBHOOK_URL?.trim();
  const secret = process.env.HELIUS_WEBHOOK_SECRET?.trim();
  const leadersFile =
    process.env.LEADERS_FILE?.trim() ||
    join(dirname(fileURLToPath(import.meta.url)), "..", "leaders.seed.json");

  const missing = [
    !webhookUrl && "WEBHOOK_URL",
    !secret && "HELIUS_WEBHOOK_SECRET",
    apply && !apiKey && "HELIUS_API_KEY (needed for --apply)",
  ].filter(Boolean);
  if (missing.length > 0) {
    console.error(`Missing env: ${missing.join(", ")}`);
    console.error("See the header of scripts/register-helius.ts.");
    process.exit(2);
  }

  const seeds = parseSeedLeaders(await readFile(leadersFile, "utf8"));
  const payload = buildHeliusWebhookPayload({
    webhookUrl: webhookUrl as string,
    addresses: seeds.map((s) => s.wallet),
    authHeader: secret as string,
  });

  console.log(
    `Helius webhook payload (${payload.accountAddresses.length} leader addresses):`,
  );
  console.log(JSON.stringify(redactHeliusPayload(payload), null, 2));

  if (!apply) {
    console.log(
      "\nDry run only — nothing was sent. Re-run with --apply to create it.",
    );
    return;
  }

  const res = await fetch(
    `https://mainnet.helius-rpc.com/v0/webhooks?api-key=${encodeURIComponent(
      apiKey as string,
    )}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    console.error(`Helius rejected the webhook (HTTP ${res.status}).`);
    console.error(
      typeof body === "object" && body !== null
        ? JSON.stringify(body).slice(0, 500)
        : "(no JSON body)",
    );
    process.exit(1);
  }
  const id =
    typeof body === "object" && body !== null && "webhookID" in body
      ? String((body as { webhookID: unknown }).webhookID)
      : "(unknown)";
  console.log(`\nWebhook created. webhookID: ${id}`);
  console.log(
    "Save that ID. Deliveries go to " +
      payload.webhookURL +
      " — watch bot logs for 'Helius webhook:' lines.",
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : "Unknown error");
  process.exit(1);
});
