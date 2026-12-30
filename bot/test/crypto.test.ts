import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { encryptSecret, decryptSecret } from "../src/crypto.js";

const masterKey = randomBytes(32);
const secretKey = randomBytes(64); // Solana secret key size

test("encrypt/decrypt roundtrip returns the original secret", () => {
  const payload = encryptSecret(secretKey, masterKey);
  assert.ok(payload.startsWith("v1:"));
  assert.ok(!payload.includes(secretKey.toString("base64")));
  assert.deepEqual(decryptSecret(payload, masterKey), secretKey);
});

test("each encryption uses a fresh IV (same input, different payload)", () => {
  const a = encryptSecret(secretKey, masterKey);
  const b = encryptSecret(secretKey, masterKey);
  assert.notEqual(a, b);
  assert.deepEqual(decryptSecret(a, masterKey), secretKey);
  assert.deepEqual(decryptSecret(b, masterKey), secretKey);
});

test("decrypt with the wrong master key fails", () => {
  const payload = encryptSecret(secretKey, masterKey);
  assert.throws(() => decryptSecret(payload, randomBytes(32)));
});

test("tampered ciphertext fails authentication", () => {
  const payload = encryptSecret(secretKey, masterKey);
  const parts = payload.split(":");
  const data = Buffer.from(parts[3]!, "base64");
  data[0] = data[0]! ^ 0xff;
  parts[3] = data.toString("base64");
  assert.throws(() => decryptSecret(parts.join(":"), masterKey));
});

test("unknown format is rejected", () => {
  assert.throws(() => decryptSecret("not-a-payload", masterKey));
  assert.throws(() => decryptSecret("v9:a:b:c", masterKey));
});

test("master key must be 32 bytes", () => {
  assert.throws(() => encryptSecret(secretKey, randomBytes(16)));
});
