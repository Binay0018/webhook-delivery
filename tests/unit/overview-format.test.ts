import { describe, expect, test } from "@jest/globals";
import {
  buildLineChartGeometry,
  chartTickIndices,
  deltaTone,
  deliveryStatusLabel,
  failureLabel,
  formatCompactCount,
  formatLatencyMs,
  formatPercent,
  formatRelativeTime,
  formatSignedMs,
  formatSignedPercent,
  formatSignedPoints,
  rangeBucketLabel,
} from "@/lib/observability/overview-format";

describe("overview formatting", () => {
  test("formats counts, rates, latency, and signed deltas without inventing values", () => {
    expect(formatPercent(0.9942)).toBe("99.42%");
    expect(formatPercent(null)).toBe("—");
    expect(formatLatencyMs(142)).toBe("142 ms");
    expect(formatLatencyMs(null)).toBe("—");
    expect(formatSignedPercent(12.34)).toBe("+12.3%");
    expect(formatSignedPercent(-4.5)).toBe("-4.5%");
    expect(formatSignedPercent(null)).toBeNull();
    expect(formatSignedPoints(0.083)).toBe("+0.08 pp");
    expect(formatSignedMs(-18)).toBe("-18 ms");
    expect(formatSignedMs(0)).toBe("0 ms");
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(1500)).toBe("1.5k");
    expect(formatCompactCount(2_000_000)).toBe("2M");
  });

  test("assigns delta tone with lower-is-better support", () => {
    expect(deltaTone(10)).toBe("positive");
    expect(deltaTone(10, true)).toBe("negative");
    expect(deltaTone(-10, true)).toBe("positive");
    expect(deltaTone(0, true)).toBe("neutral");
    expect(deltaTone(null)).toBe("none");
  });

  test("derives delivery labels and failure labels from real states", () => {
    expect(deliveryStatusLabel({ status: "SUCCEEDED", isPaused: false, attemptCount: 1 })).toEqual({
      label: "Succeeded",
      tone: "success",
    });
    expect(deliveryStatusLabel({ status: "DEAD_LETTER", isPaused: false, attemptCount: 8 })).toEqual({
      label: "Failed",
      tone: "danger",
    });
    expect(deliveryStatusLabel({ status: "PENDING", isPaused: true, attemptCount: 0 })).toEqual({
      label: "Paused",
      tone: "neutral",
    });
    expect(deliveryStatusLabel({ status: "PENDING", isPaused: false, attemptCount: 2 })).toEqual({
      label: "Retrying",
      tone: "warning",
    });
    expect(deliveryStatusLabel({ status: "PENDING", isPaused: false, attemptCount: 0 })).toEqual({
      label: "Pending",
      tone: "neutral",
    });

    expect(failureLabel({ responseStatus: 503, failureReason: null })).toBe("503");
    expect(failureLabel({ responseStatus: null, failureReason: "Request TIMEOUT" })).toBe(
      "Timeout",
    );
    expect(failureLabel({ responseStatus: null, failureReason: "ECONNREFUSED" })).toBe(
      "Failed",
    );
    expect(failureLabel(null)).toBe("Failed");
  });

  test("formats relative timestamps against the supplied window end", () => {
    const end = "2026-12-31T12:00:00.000Z";
    expect(formatRelativeTime("2026-12-31T11:59:46.000Z", end)).toBe("14s ago");
    expect(formatRelativeTime("2026-12-31T11:58:00.000Z", end)).toBe("2m ago");
    expect(formatRelativeTime("2026-12-31T09:00:00.000Z", end)).toBe("3h ago");
    expect(formatRelativeTime("2026-12-29T12:00:00.000Z", end)).toBe("2d ago");
    // Future relative to an old anchor is clamped to "just now" rather than negative.
    expect(formatRelativeTime("2026-12-31T12:00:01.000Z", end)).toBe("0s ago");
  });

  test("builds range labels, ticks, and chart geometry from counts", () => {
    expect(rangeBucketLabel("24h", 0, 24)).toBe("24h ago");
    expect(rangeBucketLabel("24h", 6, 24)).toBe("18h ago");
    expect(rangeBucketLabel("24h", 23, 24)).toBe("Now");
    expect(rangeBucketLabel("30d", 0, 30)).toBe("30d ago");
    expect(chartTickIndices(6)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(chartTickIndices(24)).toEqual([0, 6, 12, 18, 23]);
    expect(chartTickIndices(30)).toEqual([0, 8, 15, 23, 29]);

    const geometry = buildLineChartGeometry([0, 5, 2, 8], {
      width: 400,
      height: 200,
      paddingX: 20,
      paddingTop: 10,
      paddingBottom: 20,
    });
    expect(geometry.yMax).toBe(8);
    expect(geometry.yTicks).toEqual([0, 2, 4, 6, 8]);
    expect(geometry.points).toHaveLength(4);
    expect(geometry.points[0]?.x).toBe(20);
    expect(geometry.points[3]?.x).toBe(380);
    // Max value sits at the top padding line and zero sits on the baseline.
    expect(geometry.points[3]?.y).toBe(10);
    expect(geometry.points[0]?.y).toBe(180);
    expect(geometry.path.startsWith("M 20.00 180.00")).toBe(true);
    expect(geometry.areaPath.endsWith("Z")).toBe(true);
  });
});
