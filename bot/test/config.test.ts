import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { loadConfig, ConfigError, DEFAULT_SOLANA_RPC_URL } from "../src/config.js";

const validEnv = {
  BOT_TOKEN: "123456789:AAfake-token-for-tests-only-1234",
  WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
};

test("missing required vars are listed by name, without values", () => {
  assert.throws(
    () => loadConfig({}),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /BOT_TOKEN/);
      assert.match(err.message, /WALLET_MASTER_KEY/);
      return true;
    },
  );
});

test("valid minimal env loads with defaults", () => {
  const config = loadConfig(validEnv);
  assert.equal(config.botToken, validEnv.BOT_TOKEN);
  assert.equal(config.walletMasterKey.length, 32);
  assert.equal(config.databaseUrl, undefined);
  assert.equal(config.solanaRpcUrl, DEFAULT_SOLANA_RPC_URL);
  assert.equal(config.port, 3000);
  assert.equal(config.webhookUrl, undefined);
});

test("master key that is not 32-byte base64 is rejected", () => {
  assert.throws(
    () =>
      loadConfig({
        ...validEnv,
        WALLET_MASTER_KEY: randomBytes(16).toString("base64"),
      }),
    ConfigError,
  );
  assert.throws(
    () => loadConfig({ ...validEnv, WALLET_MASTER_KEY: "!!!not-base64!!!" }),
    ConfigError,
  );
});

test("WEBHOOK_URL without WEBHOOK_SECRET is rejected", () => {
  assert.throws(
    () =>
      loadConfig({
        ...validEnv,
        WEBHOOK_URL: "https://example.com/webhook",
        DATABASE_URL: "postgres://u:p@host:5432/db",
      }),
    /WEBHOOK_SECRET/,
  );
  const config = loadConfig({
    ...validEnv,
    WEBHOOK_URL: "https://example.com/webhook",
    WEBHOOK_SECRET: "test-secret-0123456789abcdef",
    DATABASE_URL: "postgres://u:p@host:5432/db",
  });
  assert.equal(config.webhookUrl, "https://example.com/webhook");
});

test("invalid PORT is rejected", () => {
  assert.throws(() => loadConfig({ ...validEnv, PORT: "abc" }), ConfigError);
  assert.throws(() => loadConfig({ ...validEnv, PORT: "99999" }), ConfigError);
});

test("watcher env vars load with defaults and validation", () => {
  const config = loadConfig(validEnv);
  assert.equal(config.minLeaderBuyUsd, 200);
  assert.equal(config.heliusWebhookSecret, undefined);
  const custom = loadConfig({
    ...validEnv,
    MIN_LEADER_BUY_USD: "500",
    HELIUS_WEBHOOK_SECRET: "abc0123456789abcdef",
    LEADERS_FILE: "leaders.json",
  });
  assert.equal(custom.minLeaderBuyUsd, 500);
  assert.equal(custom.heliusWebhookSecret, "abc0123456789abcdef");
  assert.equal(custom.leadersFile, "leaders.json");
  assert.throws(
    () => loadConfig({ ...validEnv, MIN_LEADER_BUY_USD: "-5" }),
    ConfigError,
  );
  assert.throws(
    () => loadConfig({ ...validEnv, MIN_LEADER_BUY_USD: "lots" }),
    ConfigError,
  );
});
