/**
 * Encryption for wallet secret keys at rest (PROJECT_PLAN.md §4).
 *
 * AES-256-GCM with a random 96-bit IV per wallet and an authentication tag,
 * so tampering with the stored value is detected on decrypt. The master key
 * lives only in the environment (WALLET_MASTER_KEY), never in the database
 * or the repo. Plaintext keys exist only in memory at signing time.
 *
 * Stored format (versioned so we can rotate schemes later):
 *   v2:<iv base64>:<authTag base64>:<ciphertext base64>
 * v2 binds the ciphertext to the wallet pubkey as GCM AAD. v1 (no AAD)
 * is still decryptable for wallets created before v0.5.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v2";
const LEGACY_VERSION = "v1";
const IV_BYTES = 12; // recommended IV size for AES-GCM

function assertMasterKey(masterKey: Buffer): void {
  if (masterKey.length !== 32) {
    throw new Error("Master key must be exactly 32 bytes for AES-256.");
  }
}

export function encryptSecret(
  plaintext: Buffer,
  masterKey: Buffer,
  aad?: string,
): string {
  assertMasterKey(masterKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
  // Bind the ciphertext to its wallet pubkey: swapping encrypted rows
  // between users in the DB then fails authentication instead of
  // decrypting to someone else's key.
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return [
    aad ? VERSION : LEGACY_VERSION,
    iv.toString("base64"),
    authTag.toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

export function decryptSecret(
  payload: string,
  masterKey: Buffer,
  aad?: string,
): Buffer {
  assertMasterKey(masterKey);
  const parts = payload.split(":");
  if (
    parts.length !== 4 ||
    (parts[0] !== VERSION && parts[0] !== LEGACY_VERSION)
  ) {
    throw new Error("Encrypted secret has an unknown format.");
  }
  const [, ivB64, tagB64, dataB64] = parts as [string, string, string, string];
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error("Encrypted secret has an unknown format.");
  }
  const decipher = createDecipheriv("aes-256-gcm", masterKey, iv);
  if (parts[0] === VERSION) {
    if (!aad) throw new Error("Encrypted secret requires its wallet binding.");
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }
  decipher.setAuthTag(tag);
  // Throws if the key is wrong or the payload was tampered with.
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]);
}
