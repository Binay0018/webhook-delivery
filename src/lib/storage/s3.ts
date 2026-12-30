import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { ServerEnv } from "@/lib/env";

/** Raw bodies strictly larger than this are offloaded to object storage. */
export const PAYLOAD_S3_THRESHOLD_BYTES = 32 * 1024;

export const EVENT_PAYLOAD_KEY_PREFIX = "events/";
export const DEAD_LETTER_ARCHIVE_KEY_PREFIX = "dead-letters/";

export interface StoredObject {
  key: string;
  lastModified: Date | null;
}

export interface StoredObjectPage {
  objects: StoredObject[];
  nextContinuationToken?: string;
}

export interface PresignedDownloadUrl {
  url: string;
  expiresAt: string;
}

/**
 * Small storage boundary shared by the web app (ingest + presigned downloads)
 * and the worker (payload reads + dead-letter archives + orphan cleanup).
 */
export interface PayloadStorage {
  readonly bucket: string;
  putObject(key: string, body: Uint8Array, contentType?: string): Promise<void>;
  getObjectBytes(key: string): Promise<Uint8Array>;
  deleteObject(key: string): Promise<void>;
  listObjects(prefix: string, continuationToken?: string): Promise<StoredObjectPage>;
  createPresignedDownloadUrl(key: string, now?: Date): Promise<PresignedDownloadUrl>;
}

export function buildEventPayloadKey(eventId: string): string {
  return `${EVENT_PAYLOAD_KEY_PREFIX}${eventId}`;
}

export function buildDeadLetterArchiveKey(
  deliveryId: string,
  runNumber: number,
): string {
  return `${DEAD_LETTER_ARCHIVE_KEY_PREFIX}${deliveryId}/run-${runNumber}.json`;
}

export interface S3StorageConfig {
  region: string;
  bucket: string;
  /** Custom S3-compatible endpoint (for example local Garage or Cloudflare R2). */
  endpoint?: string;
  forcePathStyle: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  presignExpiresSeconds: number;
}

export type S3Env = Pick<
  ServerEnv,
  | "AWS_REGION"
  | "S3_BUCKET"
  | "AWS_ACCESS_KEY_ID"
  | "AWS_SECRET_ACCESS_KEY"
  | "S3_ENDPOINT"
  | "S3_FORCE_PATH_STYLE"
  | "S3_PRESIGN_EXPIRES_SECONDS"
>;

/**
 * S3 is an opt-in capability: no bucket/region means inline-only mode.
 * Returns null when storage is not configured.
 */
export function getS3StorageConfig(env: S3Env): S3StorageConfig | null {
  if (!env.AWS_REGION || !env.S3_BUCKET) return null;

  return {
    region: env.AWS_REGION,
    bucket: env.S3_BUCKET,
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    ...(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
      ? {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
        }
      : {}),
    presignExpiresSeconds: env.S3_PRESIGN_EXPIRES_SECONDS,
  };
}

export class S3PayloadStorage implements PayloadStorage {
  readonly bucket: string;
  private readonly client: S3Client;
  private readonly presignExpiresSeconds: number;

  constructor(config: S3StorageConfig, client?: S3Client) {
    this.bucket = config.bucket;
    this.presignExpiresSeconds = config.presignExpiresSeconds;
    this.client =
      client ??
      new S3Client({
        region: config.region,
        ...(config.endpoint ? { endpoint: config.endpoint } : {}),
        forcePathStyle: config.forcePathStyle,
        ...(config.accessKeyId && config.secretAccessKey
          ? {
              credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey,
              },
            }
          : {}),
      });
  }

  async putObject(
    key: string,
    body: Uint8Array,
    contentType = "application/octet-stream",
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.byteLength,
      }),
    );
  }

  async getObjectBytes(key: string): Promise<Uint8Array> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
    if (!response.Body) {
      throw new Error("Object storage returned an empty response body.");
    }
    const bytes = await response.Body.transformToByteArray();
    return Uint8Array.from(bytes);
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }

  async listObjects(
    prefix: string,
    continuationToken?: string,
  ): Promise<StoredObjectPage> {
    const response = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }),
    );

    const objects: StoredObject[] = [];
    for (const item of response.Contents ?? []) {
      if (!item.Key) continue;
      objects.push({
        key: item.Key,
        lastModified: item.LastModified ?? null,
      });
    }

    return {
      objects,
      ...(response.IsTruncated && response.NextContinuationToken
        ? { nextContinuationToken: response.NextContinuationToken }
        : {}),
    };
  }

  async createPresignedDownloadUrl(
    key: string,
    now: Date = new Date(),
  ): Promise<PresignedDownloadUrl> {
    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
      { expiresIn: this.presignExpiresSeconds, signingDate: now },
    );

    return {
      url,
      expiresAt: new Date(
        now.getTime() + this.presignExpiresSeconds * 1_000,
      ).toISOString(),
    };
  }
}

export function createPayloadStorageFromEnv(env: S3Env): PayloadStorage | null {
  const config = getS3StorageConfig(env);
  return config ? new S3PayloadStorage(config) : null;
}
