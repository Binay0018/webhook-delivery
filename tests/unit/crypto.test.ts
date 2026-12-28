import { describe, expect, test } from "@jest/globals";
import {
  API_KEY_PREFIX,
  API_KEY_PREFIX_LENGTH,
  decryptSigningSecret,
  encryptSigningSecret,
  generateApiKey,
  generateSigningSecret,
  hashApiKey,
  parseEncryptionKey,
  SIGNING_SECRET_PREFIX,
} from "@/lib/crypto/secrets";

const KEY = Buffer.alloc(32, 9);
const OTHER_KEY = Buffer.alloc(32, 10);

describe("API keys", () => {
  test("generates a whk_ key whose stored prefix and hash never contain the full secret", () => {
    const generated = generateApiKey();

    expect(generated.plaintext.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(generated.plaintext.length).toBeGreaterThan(40);
    expect(generated.keyPrefix).toHaveLength(API_KEY_PREFIX_LENGTH);
    expect(generated.keyPrefix).toBe(generated.plaintext.slice(0, API_KEY_PREFIX_LENGTH));
    expect(generated.keyPrefix).not.toBe(generated.plaintext);
    expect(generated.keyHash).toBe(hashApiKey(generated.plaintext));
    expect(generated.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(generated.keyHash).not.toContain(generated.plaintext);
  });

  test("generates unique keys on every call", () => {
    const first = generateApiKey();
    const second = generateApiKey();
    expect(first.plaintext).not.toBe(second.plaintext);
    expect(first.keyHash).not.toBe(second.keyHash);
  });
});

describe("signing secrets", () => {
  test("generates a whsec_ secret", () => {
    const secret = generateSigningSecret();
    expect(secret.startsWith(SIGNING_SECRET_PREFIX)).toBe(true);
    expect(secret.length).toBeGreaterThan(40);
    expect(generateSigningSecret()).not.toBe(secret);
  });

  test("encrypts and decrypts with AES-256-GCM using a random IV", () => {
    const secret = generateSigningSecret();
    const first = encryptSigningSecret(secret, KEY);
    const second = encryptSigningSecret(secret, KEY);

    expect(first[0]).toBe(1);
    expect(Buffer.from(first).toString("utf8")).not.toContain(secret);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false);
    expect(decryptSigningSecret(first, KEY)).toBe(secret);
    expect(decryptSigningSecret(second, KEY)).toBe(secret);
  });

  test("rejects tampered ciphertext, auth tag, version, wrong key and malformed envelopes", () => {
    const secret = generateSigningSecret();
    const envelope = encryptSigningSecret(secret, KEY);

    const tamperedCiphertext = Uint8Array.from(envelope);
    tamperedCiphertext[tamperedCiphertext.length - 1] ^= 0xff;
    expect(() => decryptSigningSecret(tamperedCiphertext, KEY)).toThrow(/authentication failed/);

    const tamperedTag = Uint8Array.from(envelope);
    tamperedTag[1 + 12] ^= 0xff;
    expect(() => decryptSigningSecret(tamperedTag, KEY)).toThrow(/authentication failed/);

    const badVersion = Uint8Array.from(envelope);
    badVersion[0] = 2;
    expect(() => decryptSigningSecret(badVersion, KEY)).toThrow(/unsupported envelope version/);

    expect(() => decryptSigningSecret(envelope, OTHER_KEY)).toThrow(/authentication failed/);
    expect(() => decryptSigningSecret(new Uint8Array(10), KEY)).toThrow(/malformed envelope/);
  });

  test("validates encryption key length", () => {
    expect(parseEncryptionKey(KEY.toString("base64")).equals(KEY)).toBe(true);
    expect(() => parseEncryptionKey(Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
    expect(() => encryptSigningSecret("whsec_test", Buffer.alloc(16))).toThrow(/32 bytes/);
  });
});
