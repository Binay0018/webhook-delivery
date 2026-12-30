import { getServerEnv } from "@/lib/env";
import { createPayloadStorageFromEnv, type PayloadStorage } from "@/lib/storage/s3";

let cachedStorage: PayloadStorage | null | undefined;

/**
 * Web/API-side lazy storage singleton. Returns null when S3 is not configured,
 * which keeps inline-only behavior for all payloads up to the 256 KiB limit.
 */
export function getPayloadStorage(): PayloadStorage | null {
  if (cachedStorage === undefined) {
    cachedStorage = createPayloadStorageFromEnv(getServerEnv());
  }
  return cachedStorage;
}
