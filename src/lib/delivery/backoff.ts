export interface BackoffOptions {
  /** Base delay in milliseconds (production default: 30_000). */
  baseDelayMs: number;
  /** Maximum delay ceiling in milliseconds (production default: 3_600_000). */
  maxDelayMs: number;
}

function assertValidOptions(options: BackoffOptions): void {
  const { baseDelayMs, maxDelayMs } = options;

  if (!Number.isInteger(baseDelayMs) || baseDelayMs < 1) {
    throw new RangeError("baseDelayMs must be a positive integer");
  }
  if (!Number.isInteger(maxDelayMs) || maxDelayMs < 1) {
    throw new RangeError("maxDelayMs must be a positive integer");
  }
  if (maxDelayMs < baseDelayMs) {
    throw new RangeError("maxDelayMs must be greater than or equal to baseDelayMs");
  }
}

/**
 * Upper bound for the delay after failed attempt N (N is 1-based):
 *
 *   ceiling(N) = min(maxDelayMs, baseDelayMs * 2^(N - 1))
 *
 * With the approved defaults (30s base, 1h cap) the first seven ceilings are
 * 30s, 60s, 120s, 240s, 480s, 960s and 1920s. The 8th failure is final and
 * dead-letters the delivery, so only seven delays are scheduled for 8 total
 * attempts. The 1h cap still guards larger configurations.
 */
export function getBackoffCeilingMs(attemptNumber: number, options: BackoffOptions): number {
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1) {
    throw new RangeError("attemptNumber must be a positive integer");
  }
  assertValidOptions(options);

  const exponential = options.baseDelayMs * 2 ** (attemptNumber - 1);
  return Math.min(options.maxDelayMs, exponential);
}

/**
 * Full-jitter delay: uniformly distributed in [0, ceiling(attemptNumber)).
 * `random` must return a number in [0, 1) and is injectable for deterministic tests.
 */
export function computeBackoffDelayMs(
  attemptNumber: number,
  options: BackoffOptions,
  random: () => number = Math.random,
): number {
  const ceilingMs = getBackoffCeilingMs(attemptNumber, options);
  const sample = random();

  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
    throw new RangeError("random() must return a number in [0, 1)");
  }

  return Math.floor(sample * ceilingMs);
}
