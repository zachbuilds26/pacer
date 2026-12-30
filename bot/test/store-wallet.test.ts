import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { InMemoryStore } from "../src/store.js";
import { ensureWallet } from "../src/wallet.js";
import { decryptSecret } from "../src/crypto.js";

test("in-memory store: upsert user and wallet roundtrip", async () => {
  const store = new InMemoryStore();
  await store.init();
  const user = await store.upsertUser("42", "emmanuel");
  assert.equal(user.telegramId, "42");
  const updated = await store.upsertUser("42", "emmanuel2");
  assert.equal(updated.username, "emmanuel2");
  assert.equal((await store.getUser("42"))?.username, "emmanuel2");
  assert.equal(await store.getUser("nope"), null);
  await store.close();
});

test("ensureWallet creates once, stores only encrypted secret", async () => {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("7", null);
  const masterKey = randomBytes(32);

  const first = await ensureWallet(store, masterKey, "7");
  assert.equal(first.created, true);

  const second = await ensureWallet(store, masterKey, "7");
  assert.equal(second.created, false);
  assert.equal(second.pubkey, first.pubkey);

  const stored = await store.getWalletByUser("7");
  assert.ok(stored);
  assert.equal(stored.pubkey, first.pubkey);
  // Stored value is encrypted, and decrypts to a keypair matching pubkey.
  assert.ok(stored.encryptedSecret.startsWith("v2:"));
  const secret = decryptSecret(stored.encryptedSecret, masterKey, stored.pubkey);
  assert.equal(secret.length, 64);
  const keypair = await Keypair.fromSecretKey(new Uint8Array(secret));
  assert.equal(keypair.publicKey.toBase58(), first.pubkey);
  await store.close();
});

test("different users get different wallets", async () => {
  const store = new InMemoryStore();
  await store.init();
  const masterKey = randomBytes(32);
  const a = await ensureWallet(store, masterKey, "1");
  const b = await ensureWallet(store, masterKey, "2");
  assert.notEqual(a.pubkey, b.pubkey);
  await store.close();
});
