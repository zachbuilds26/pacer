import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildHeliusWebhookPayload,
  heliusWebhookUrl,
  redactHeliusPayload,
} from "../src/helius.js";

const ADDR = "DyXg3Xp6BoMq5K6Nmdb7hEzPMpkRWH2aXHHZhUgN1gd6";
const ADDR2 = "Bp1DVXsQ1NNb2vMNowPvwiU3bWaw5AepbS9t3cMAeuwX";
const SECRET = "0123456789abcdef0123456789abcdef";

test("webhook URL normalizes base, telegram and helius forms", () => {
  assert.equal(
    heliusWebhookUrl("https://pacer.up.railway.app"),
    "https://pacer.up.railway.app/webhooks/helius",
  );
  assert.equal(
    heliusWebhookUrl("https://pacer.up.railway.app/webhook"),
    "https://pacer.up.railway.app/webhooks/helius",
  );
  assert.equal(
    heliusWebhookUrl("https://pacer.up.railway.app/webhooks/helius"),
    "https://pacer.up.railway.app/webhooks/helius",
  );
  assert.throws(() => heliusWebhookUrl("http://pacer.up.railway.app"), /https/);
  assert.throws(() => heliusWebhookUrl("not a url"), /not a valid URL/);
});

test("payload: one enhanced SWAP webhook, deduped addresses, auth header", () => {
  const payload = buildHeliusWebhookPayload({
    webhookUrl: "https://pacer.up.railway.app",
    addresses: [ADDR, ADDR2, ADDR],
    authHeader: SECRET,
  });
  assert.equal(payload.webhookURL, "https://pacer.up.railway.app/webhooks/helius");
  assert.deepEqual(payload.transactionTypes, ["SWAP"]);
  assert.deepEqual(payload.accountAddresses, [ADDR, ADDR2]);
  assert.equal(payload.webhookType, "enhanced");
  assert.equal(payload.txnStatus, "success");
  assert.equal(payload.authHeader, SECRET);
});

test("payload rejects junk addresses, empty list and weak secret", () => {
  assert.throws(
    () =>
      buildHeliusWebhookPayload({
        webhookUrl: "https://pacer.up.railway.app",
        addresses: ["nope"],
        authHeader: SECRET,
      }),
    /Invalid Solana address/,
  );
  assert.throws(
    () =>
      buildHeliusWebhookPayload({
        webhookUrl: "https://pacer.up.railway.app",
        addresses: [],
        authHeader: SECRET,
      }),
    /No leader addresses/,
  );
  assert.throws(
    () =>
      buildHeliusWebhookPayload({
        webhookUrl: "https://pacer.up.railway.app",
        addresses: [ADDR],
        authHeader: "short",
      }),
    /too short/,
  );
});

test("redacted payload never contains the secret", () => {
  const payload = buildHeliusWebhookPayload({
    webhookUrl: "https://pacer.up.railway.app",
    addresses: [ADDR],
    authHeader: SECRET,
  });
  const printed = JSON.stringify(redactHeliusPayload(payload));
  assert.ok(!printed.includes(SECRET));
  assert.ok(printed.includes(ADDR));
});
