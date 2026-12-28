import { describe, expect, test } from "@jest/globals";
import {
  computeBackoffDelayMs,
  getBackoffCeilingMs,
  type BackoffOptions,
} from "@/lib/delivery/backoff";

const PRODUCTION_DEFAULTS: BackoffOptions = {
  baseDelayMs: 30_000,
  maxDelayMs: 3_600_000,
};

describe("getBackoffCeilingMs", () => {
  test("approved defaults produce 30s, 60s, 120s, 240s, 480s, 960s, 1920s", () => {
    const ceilingsInSeconds = [1, 2, 3, 4, 5, 6, 7].map(
      (attemptNumber) =>
        getBackoffCeilingMs(attemptNumber, PRODUCTION_DEFAULTS) / 1_000,
    );

    expect(ceilingsInSeconds).toEqual([30, 60, 120, 240, 480, 960, 1920]);
  });

  test("the 7th backoff ceiling is exactly 1,920,000 ms (the earlier 960s was wrong)", () => {
    expect(getBackoffCeilingMs(7, PRODUCTION_DEFAULTS)).toBe(1_920_000);
  });

  test("the 1h cap applies in the formula for larger configurations", () => {
    // Attempt 8 is never scheduled at the 8-attempt default, but configurations
    // with more attempts must still respect the cap.
    expect(getBackoffCeilingMs(8, PRODUCTION_DEFAULTS)).toBe(3_600_000);
    expect(getBackoffCeilingMs(50, PRODUCTION_DEFAULTS)).toBe(3_600_000);
  });

  test("short test/demo overrides are supported", () => {
    const fast: BackoffOptions = { baseDelayMs: 100, maxDelayMs: 1_000 };

    expect([1, 2, 3, 4, 5, 6, 7].map((n) => getBackoffCeilingMs(n, fast))).toEqual([
      100, 200, 400, 800, 1_000, 1_000, 1_000,
    ]);
  });

  test("rejects invalid options and attempt numbers", () => {
    expect(() => getBackoffCeilingMs(0, PRODUCTION_DEFAULTS)).toThrow(RangeError);
    expect(() => getBackoffCeilingMs(1.5, PRODUCTION_DEFAULTS)).toThrow(RangeError);
    expect(() =>
      getBackoffCeilingMs(1, { baseDelayMs: 0, maxDelayMs: 1_000 }),
    ).toThrow(RangeError);
    expect(() =>
      getBackoffCeilingMs(1, { baseDelayMs: 2_000, maxDelayMs: 1_000 }),
    ).toThrow(RangeError);
    expect(() =>
      getBackoffCeilingMs(1, { baseDelayMs: 100.5, maxDelayMs: 1_000 }),
    ).toThrow(RangeError);
  });
});

describe("computeBackoffDelayMs (full jitter)", () => {
  test("returns 0 when the injected RNG returns 0", () => {
    expect(computeBackoffDelayMs(7, PRODUCTION_DEFAULTS, () => 0)).toBe(0);
  });

  test("scales with the injected RNG and stays strictly below the ceiling", () => {
    // Attempt 2 ceiling = 60,000 ms.
    expect(computeBackoffDelayMs(2, PRODUCTION_DEFAULTS, () => 0.5)).toBe(30_000);

    const nearCeiling = computeBackoffDelayMs(7, PRODUCTION_DEFAULTS, () => 0.999999);
    expect(nearCeiling).toBeGreaterThanOrEqual(1_919_000);
    expect(nearCeiling).toBeLessThan(1_920_000);
  });

  test("stays within [0, ceiling) for arbitrary random samples", () => {
    const samples = [0, 0.000001, 0.1, 0.25, 0.5, 0.75, 0.999999];
    let sampleIndex = 0;
    const rng = (): number => {
      const value = samples[sampleIndex % samples.length];
      sampleIndex += 1;
      return value;
    };

    for (let attemptNumber = 1; attemptNumber <= 8; attemptNumber += 1) {
      const ceiling = getBackoffCeilingMs(attemptNumber, PRODUCTION_DEFAULTS);
      for (let i = 0; i < 25; i += 1) {
        const delay = computeBackoffDelayMs(attemptNumber, PRODUCTION_DEFAULTS, rng);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThan(ceiling);
      }
    }
  });

  test.each([-0.1, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid RNG output %p",
    (sample) => {
      expect(() =>
        computeBackoffDelayMs(1, PRODUCTION_DEFAULTS, () => sample),
      ).toThrow(RangeError);
    },
  );
});
