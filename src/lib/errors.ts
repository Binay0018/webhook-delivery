import type { ZodType } from "zod";

/** Error type safe to map directly to an API response. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function validationError(message: string): AppError {
  return new AppError(422, "validation_error", message);
}

export function notFoundError(): AppError {
  return new AppError(404, "not_found", "Resource not found.");
}

export function conflictError(message: string): AppError {
  return new AppError(409, "conflict", message);
}

/** Our payload/archive object store is unavailable; callers may retry later. */
export function storageUnavailableError(): AppError {
  return new AppError(
    503,
    "storage_unavailable",
    "Payload storage is temporarily unavailable.",
  );
}

/** Validate unknown JSON input and throw a single readable 422 AppError. */
export function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
      .join("; ");
    throw validationError(details);
  }
  return result.data;
}
