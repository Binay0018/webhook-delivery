import type { PrismaClient } from "@/generated/prisma/client";
import {
  DEAD_LETTER_ARCHIVE_KEY_PREFIX,
  EVENT_PAYLOAD_KEY_PREFIX,
  type PayloadStorage,
} from "@/lib/storage/s3";

/** Objects newer than this are never deleted: an upload may precede its DB commit. */
export const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

export interface CleanupOrphanedObjectsOptions {
  prisma: PrismaClient;
  storage: PayloadStorage;
  now?: Date;
  graceMs?: number;
  prefixes?: readonly string[];
}

export interface OrphanCleanupResult {
  scanned: number;
  referenced: number;
  deleted: number;
  failed: number;
  skippedRecent: number;
}

/**
 * Deletes objects under our storage prefixes that are older than the grace
 * window and not referenced by Event.payloadS3Key or DeadLetter.archiveS3Key.
 * DB reference lookup happens per page BEFORE any delete; if the lookup fails,
 * nothing in that page is deleted.
 */
export async function cleanupOrphanedObjects(
  options: CleanupOrphanedObjectsOptions,
): Promise<OrphanCleanupResult> {
  const { prisma, storage } = options;
  const now = options.now ?? new Date();
  const graceMs = options.graceMs ?? DEFAULT_ORPHAN_GRACE_MS;
  if (!Number.isFinite(graceMs) || graceMs < 0) {
    throw new RangeError("graceMs must be a non-negative finite number");
  }

  const prefixes = options.prefixes ?? [
    EVENT_PAYLOAD_KEY_PREFIX,
    DEAD_LETTER_ARCHIVE_KEY_PREFIX,
  ];
  const cutoffMs = now.getTime() - graceMs;
  const result: OrphanCleanupResult = {
    scanned: 0,
    referenced: 0,
    deleted: 0,
    failed: 0,
    skippedRecent: 0,
  };

  for (const prefix of prefixes) {
    let continuationToken: string | undefined;

    do {
      const page = await storage.listObjects(prefix, continuationToken);
      result.scanned += page.objects.length;

      const candidates = page.objects.filter((object) => {
        if (
          !object.lastModified ||
          Number.isNaN(object.lastModified.getTime()) ||
          object.lastModified.getTime() > cutoffMs
        ) {
          result.skippedRecent += 1;
          return false;
        }
        return true;
      });

      if (candidates.length > 0) {
        const keys = candidates.map((object) => object.key);
        const [events, deadLetters] = await Promise.all([
          prisma.event.findMany({
            where: { payloadS3Key: { in: keys } },
            select: { payloadS3Key: true },
          }),
          prisma.deadLetter.findMany({
            where: { archiveS3Key: { in: keys } },
            select: { archiveS3Key: true },
          }),
        ]);

        const referencedKeys = new Set<string>();
        for (const event of events) {
          if (event.payloadS3Key) referencedKeys.add(event.payloadS3Key);
        }
        for (const deadLetter of deadLetters) {
          if (deadLetter.archiveS3Key) referencedKeys.add(deadLetter.archiveS3Key);
        }

        for (const object of candidates) {
          if (referencedKeys.has(object.key)) {
            result.referenced += 1;
            continue;
          }
          try {
            await storage.deleteObject(object.key);
            result.deleted += 1;
          } catch {
            result.failed += 1;
          }
        }
      }

      continuationToken = page.nextContinuationToken;
    } while (continuationToken);
  }

  return result;
}
