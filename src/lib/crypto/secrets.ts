import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const API_KEY_PREFIX = "whk_";
export const SIGNING_SECRET_PREFIX = "whsec_";
export const API_KEY_PREFIX_LENGTH = 12;

const ENVELOPE_VERSION = 1;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const ENVELOPE_HEADER_LENGTH = 1 + IV_LENGTH + AUTH_TAG_LENGTH;
const SIGNING_SECRET_AAD = Buffer.from("webhook-delivery:endpoint-secret:v1", "utf8");

export interface GeneratedApiKey {
  /** Full key returned to the user exactly once. */
  plaintext: string;
  /** Short, non-secret display identifier stored in the database. */
  keyPrefix: string;
  /** SHA-256 hex digest stored in ApiKey.keyHash for lookup. */
  keyHash: string;
}

export function hashApiKey(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

/**
 * API keys: 256 bits of randomness, prefixed with "whk_".
 * Only the SHA-256 hash and a short prefix are stored; the full key is shown
 * once at creation time and cannot be recovered later.
 */
export function generateApiKey(): GeneratedApiKey {
  const plaintext = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return {
    plaintext,
    keyPrefix: plaintext.slice(0, API_KEY_PREFIX_LENGTH),
    keyHash: hashApiKey(plaintext),
  };
}

/** Signing secrets: 256 bits of randomness, prefixed with "whsec_". */
export function generateSigningSecret(): string {
  return `${SIGNING_SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/**
 * Envelope format (versioned for future key/format migration):
 *   byte 0      version = 1
 *   bytes 1-12  random 96-bit IV
 *   bytes 13-28 128-bit GCM authentication tag
 *   bytes 29+   AES-256-GCM ciphertext
 *
 * The header is bound as AAD so a tampered version/IV/tag fails decryption.
 */
export function encryptSigningSecret(
  plaintext: string,
  encryptionKey: Uint8Array,
): Uint8Array<ArrayBuffer> {
  assertEncryptionKey(encryptionKey);

  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
  cipher.setAAD(SIGNING_SECRET_AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const envelope = Buffer.concat([
    Buffer.from([ENVELOPE_VERSION]),
    iv,
    authTag,
    ciphertext,
  ]);

  return Uint8Array.from(envelope);
}

export function decryptSigningSecret(
  envelope: Uint8Array,
  encryptionKey: Uint8Array,
): string {
  assertEncryptionKey(encryptionKey);

  const bytes = Buffer.from(envelope);
  if (bytes.length <= ENVELOPE_HEADER_LENGTH) {
    throw new Error("Unable to decrypt signing secret: malformed envelope.");
  }
  if (bytes[0] !== ENVELOPE_VERSION) {
    throw new Error("Unable to decrypt signing secret: unsupported envelope version.");
  }

  const iv = bytes.subarray(1, 1 + IV_LENGTH);
  const authTag = bytes.subarray(1 + IV_LENGTH, ENVELOPE_HEADER_LENGTH);
  const ciphertext = bytes.subarray(ENVELOPE_HEADER_LENGTH);

  try {
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey, iv);
    decipher.setAAD(SIGNING_SECRET_AAD);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // Never leak OpenSSL internals; callers only need to know decryption failed.
    throw new Error("Unable to decrypt signing secret: authentication failed.");
  }
}

/**
 * Parses a base64-encoded 32-byte encryption key. Environment validation also
 * enforces this, but services validate defensively when called outside routes.
 */
export function parseEncryptionKey(base64Key: string): Buffer {
  const key = Buffer.from(base64Key, "base64");
  if (key.length !== 32) {
    throw new Error("ENCRYPTION_KEY must decode to exactly 32 bytes.");
  }
  return key;
}

function assertEncryptionKey(key: Uint8Array): void {
  if (key.length !== 32) {
    throw new Error("Encryption key must be exactly 32 bytes for AES-256-GCM.");
  }
}
