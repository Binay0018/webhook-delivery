import { describe, expect, test } from "@jest/globals";
import {
  buildDeadLetterArchiveKey,
  buildEventPayloadKey,
  DEAD_LETTER_ARCHIVE_KEY_PREFIX,
  EVENT_PAYLOAD_KEY_PREFIX,
  getS3StorageConfig,
  PAYLOAD_S3_THRESHOLD_BYTES,
  type S3Env,
} from "@/lib/storage/s3";

const EMPTY_S3_ENV: S3Env = {
  AWS_REGION: undefined,
  S3_BUCKET: undefined,
  AWS_ACCESS_KEY_ID: undefined,
  AWS_SECRET_ACCESS_KEY: undefined,
  S3_ENDPOINT: undefined,
  S3_FORCE_PATH_STYLE: false,
  S3_PRESIGN_EXPIRES_SECONDS: 300,
};

describe("S3 storage config and key builders", () => {
  test("uses a 32 KiB raw payload threshold", () => {
    expect(PAYLOAD_S3_THRESHOLD_BYTES).toBe(32 * 1024);
  });

  test("builds deterministic opaque keys under the cleanup prefixes", () => {
    expect(buildEventPayloadKey("event-123")).toBe("events/event-123");
    expect(buildEventPayloadKey("event-123").startsWith(EVENT_PAYLOAD_KEY_PREFIX)).toBe(
      true,
    );
    expect(buildDeadLetterArchiveKey("delivery-9", 2)).toBe(
      "dead-letters/delivery-9/run-2.json",
    );
    expect(
      buildDeadLetterArchiveKey("delivery-9", 2).startsWith(
        DEAD_LETTER_ARCHIVE_KEY_PREFIX,
      ),
    ).toBe(true);
  });

  test("returns null when region or bucket is absent (feature gate off)", () => {
    expect(getS3StorageConfig(EMPTY_S3_ENV)).toBeNull();
    expect(
      getS3StorageConfig({ ...EMPTY_S3_ENV, AWS_REGION: "us-east-1" }),
    ).toBeNull();
    expect(
      getS3StorageConfig({ ...EMPTY_S3_ENV, S3_BUCKET: "bucket" }),
    ).toBeNull();
  });

  test("maps AWS role config and custom S3-compatible endpoint config", () => {
    expect(
      getS3StorageConfig({
        ...EMPTY_S3_ENV,
        AWS_REGION: "us-east-1",
        S3_BUCKET: "private-bucket",
        S3_PRESIGN_EXPIRES_SECONDS: 120,
      }),
    ).toEqual({
      region: "us-east-1",
      bucket: "private-bucket",
      forcePathStyle: false,
      presignExpiresSeconds: 120,
    });

    expect(
      getS3StorageConfig({
        ...EMPTY_S3_ENV,
        AWS_REGION: "garage",
        S3_BUCKET: "local-bucket",
        S3_ENDPOINT: "http://localhost:3900",
        S3_FORCE_PATH_STYLE: true,
        AWS_ACCESS_KEY_ID: "id",
        AWS_SECRET_ACCESS_KEY: "secret",
      }),
    ).toEqual({
      region: "garage",
      bucket: "local-bucket",
      endpoint: "http://localhost:3900",
      forcePathStyle: true,
      accessKeyId: "id",
      secretAccessKey: "secret",
      presignExpiresSeconds: 300,
    });
  });
});
