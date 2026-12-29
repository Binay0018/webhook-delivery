import { z } from "zod";
import { AppError, validationError } from "@/lib/errors";

/** Maximum raw request body accepted by POST /api/events: 256 KiB. */
export const MAX_EVENT_BODY_BYTES = 256 * 1024;
export const MAX_EVENT_TYPE_LENGTH = 100;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export const eventTypeSchema = z
  .string()
  .trim()
  .min(1, "type is required.")
  .max(
    MAX_EVENT_TYPE_LENGTH,
    `type must be ${MAX_EVENT_TYPE_LENGTH} characters or fewer.`,
  )
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    "type must start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens.",
  );

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1, "Idempotency-Key header is required.")
  .max(
    MAX_IDEMPOTENCY_KEY_LENGTH,
    `Idempotency-Key must be ${MAX_IDEMPOTENCY_KEY_LENGTH} characters or fewer.`,
  )
  .refine(
    (value) => !/[\u0000-\u001f\u007f]/.test(value),
    "Idempotency-Key must not contain control characters.",
  );

/**
 * Event ingestion body. `payload` is a JSON object; the complete raw request
 * body (including type and payload) is stored inline and later signed/sent
 * byte-for-byte by the worker.
 */
export const ingestEventBodySchema = z
  .object({
    type: eventTypeSchema,
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

export type IngestEventBody = z.infer<typeof ingestEventBodySchema>;

export function parseIdempotencyKey(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    throw validationError("Idempotency-Key header is required.");
  }
  const result = idempotencyKeySchema.safeParse(value);
  if (!result.success) {
    const detail = result.error.issues[0]?.message ?? "Invalid Idempotency-Key header.";
    throw validationError(`Idempotency-Key: ${detail}`);
  }
  return result.data;
}

export function eventPayloadTooLargeError(): AppError {
  return new AppError(
    413,
    "payload_too_large",
    "Request body exceeds the 256 KiB limit.",
  );
}
