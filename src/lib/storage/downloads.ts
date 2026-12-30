import type { PrismaClient } from "@/generated/prisma/client";
import { AppError, notFoundError, storageUnavailableError } from "@/lib/errors";
import type { PresignedDownloadUrl, PayloadStorage } from "@/lib/storage/s3";

/**
 * Generates a short-lived presigned URL only after resolving the event through
 * the session tenant. Cross-tenant and missing IDs are indistinguishable (404).
 */
export async function createEventPayloadDownload(
  prisma: PrismaClient,
  userId: string,
  eventId: string,
  storage: PayloadStorage | null,
  now: Date = new Date(),
): Promise<PresignedDownloadUrl> {
  const event = await prisma.event.findFirst({
    where: { id: eventId, userId },
    select: { id: true, payloadS3Key: true },
  });
  if (!event) {
    throw notFoundError();
  }
  if (!storage) {
    throw storageUnavailableError();
  }
  if (!event.payloadS3Key) {
    throw new AppError(
      409,
      "payload_not_offloaded",
      "Event payload is stored inline and has no presigned URL.",
    );
  }

  return storage.createPresignedDownloadUrl(event.payloadS3Key, now);
}

/**
 * Generates a short-lived archive URL only after the dead letter is proven to
 * belong to the session tenant through its delivery -> event ownership chain.
 */
export async function createDeadLetterArchiveDownload(
  prisma: PrismaClient,
  userId: string,
  deadLetterId: string,
  storage: PayloadStorage | null,
  now: Date = new Date(),
): Promise<PresignedDownloadUrl> {
  const deadLetter = await prisma.deadLetter.findFirst({
    where: {
      id: deadLetterId,
      delivery: { event: { userId } },
    },
    select: { id: true, archiveS3Key: true },
  });
  if (!deadLetter) {
    throw notFoundError();
  }
  if (!storage) {
    throw storageUnavailableError();
  }
  if (!deadLetter.archiveS3Key) {
    throw new AppError(
      409,
      "archive_not_available",
      "Dead letter archive is not available yet.",
    );
  }

  return storage.createPresignedDownloadUrl(deadLetter.archiveS3Key, now);
}
