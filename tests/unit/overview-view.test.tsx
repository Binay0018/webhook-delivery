/**
 * @jest-environment jsdom
 */
import { describe, expect, test } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react";
import { OverviewView } from "@/components/dashboard/overview/overview-view";
import {
  OUTCOME_BUCKET_COUNT,
  type AttemptVolumeSeriesDto,
  type EndpointHealthDto,
  type OutcomeSeriesDto,
  type OverviewDataDto,
  type OverviewRange,
  type OverviewSummaryDto,
} from "@/lib/observability/overview";
import type {
  DeliveryListItemDto,
  TenantMetricsDto,
} from "@/lib/observability/service";

const NOW_ISO = "2026-12-31T12:00:00.000Z";

function makeVolumeSeries(range: OverviewRange, count: number, buckets: number[]): AttemptVolumeSeriesDto {
  return {
    range,
    totalAttempts: buckets.reduce((sum, value) => sum + value, 0),
    points: Array.from({ length: count }, (_, index) => ({
      start: new Date(Date.parse(NOW_ISO) - (count - index) * 60 * 60 * 1000).toISOString(),
      end: new Date(Date.parse(NOW_ISO) - (count - index - 1) * 60 * 60 * 1000).toISOString(),
      count: buckets[index] ?? 0,
    })),
  };
}

function makeData(overrides: Partial<OverviewDataDto> = {}): OverviewDataDto {
  const summary: OverviewSummaryDto = {
    windowStart: "2026-12-30T12:00:00.000Z",
    windowEnd: NOW_ISO,
    previousWindowStart: "2026-12-29T12:00:00.000Z",
    totalDeliveries: 18,
    succeededDeliveries: 5,
    failedDeliveries: 5,
    successRate: 0.9942,
    p95LatencyMs: 550,
    totalEndpoints: 3,
    activeEndpoints: 2,
    disabledEndpoints: 1,
    deltas: {
      totalPercent: 12.5,
      succeededPercent: 4.2,
      failedPercent: -20,
      successRatePoints: 0.08,
      p95LatencyMs: -18,
    },
  };
  const volume24h = makeVolumeSeries("24h", 24, [0, 0, 1, 2, 0, 0, 3, 1, 0, 0, 2, 0, 1, 0, 0, 2, 1, 0, 0, 1, 0, 2, 1, 0]);
  const volume7d = makeVolumeSeries("7d", 7, [1, 2, 3, 1, 2, 1, 3]);
  const volume30d = makeVolumeSeries("30d", 30, Array.from({ length: 30 }, (_, index) => index % 3));
  const outcomes: OutcomeSeriesDto = {
    totalSucceeded: 5,
    totalFailed: 5,
    successRate: 0.5,
    points: Array.from({ length: OUTCOME_BUCKET_COUNT }, (_, index) => ({
      start: new Date(Date.parse(NOW_ISO) - (6 - index) * 4 * 60 * 60 * 1000).toISOString(),
      end: new Date(Date.parse(NOW_ISO) - (5 - index) * 4 * 60 * 60 * 1000).toISOString(),
      succeeded: index === 0 ? 3 : index === 5 ? 2 : 0,
      failed: index === 0 ? 1 : index === 5 ? 4 : 0,
    })),
  };
  const endpointHealth: EndpointHealthDto[] = [
    {
      id: "ep-orders",
      name: "Orders",
      url: "https://orders.example.test/hook",
      status: "ACTIVE",
      succeeded: 5,
      failed: 0,
      successRate: 1,
    },
    {
      id: "ep-legacy",
      name: "Legacy",
      url: "https://legacy.example.test/hook",
      status: "DISABLED",
      succeeded: 0,
      failed: 0,
      successRate: null,
    },
  ];
  return {
    summary,
    volume: { "24h": volume24h, "7d": volume7d, "30d": volume30d },
    outcomes,
    endpointHealth,
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<DeliveryListItemDto> = {}): DeliveryListItemDto {
  return {
    id: "delivery-1",
    eventId: "evt-12345678-1234-1234-1234-1234567890ab",
    eventType: "order.created",
    endpointId: "ep-orders",
    endpointName: "Orders",
    endpointStatus: "ACTIVE",
    status: "SUCCEEDED",
    isPaused: false,
    runNumber: 1,
    replayCount: 0,
    attemptCount: 2,
    nextAttemptAt: NOW_ISO,
    lastError: null,
    completedAt: null,
    createdAt: "2026-12-31T11:58:00.000Z",
    latestAttempt: {
      attemptNumber: 2,
      status: "SUCCEEDED",
      responseStatus: 200,
      latencyMs: 142,
      failureReason: null,
      startedAt: "2026-12-31T11:58:01.000Z",
    },
    ...overrides,
  };
}

const METRICS: TenantMetricsDto = {
  queueDepth: 1,
  pausedCount: 7,
  succeededCount: 5,
  deadLetterCount: 5,
  openDeadLetterCount: 5,
  successRate: 0.5,
  p95LatencyMs: 550,
};

describe("OverviewView", () => {
  test("renders real KPI values, queue state, endpoint health, and activity", () => {
    render(
      <OverviewView
        data={makeData()}
        metrics={METRICS}
        recentFailures={[
          makeDelivery({
            id: "failed-1",
            eventId: "evt-failed-1",
            eventType: "invoice.paid",
            endpointName: "Billing",
            status: "DEAD_LETTER",
            latestAttempt: {
              attemptNumber: 8,
              status: "FAILED",
              responseStatus: 503,
              latencyMs: 551,
              failureReason: "HTTP 503",
              startedAt: NOW_ISO,
            },
          }),
        ]}
        recentActivity={[makeDelivery({ status: "PENDING", attemptCount: 1, isPaused: false })]}
        maxAttempts={8}
        windowEndIso={NOW_ISO}
        links={{
          addEndpoint: "/dashboard/endpoints#add-endpoint",
          endpoints: "/dashboard/endpoints",
          deadLetters: "/dashboard/dead-letters",
          deliveries: "/dashboard/deliveries",
        }}
      />,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Delivery Overview" })).toBeTruthy();
    expect(screen.getByText("Total deliveries (24h)")).toBeTruthy();
    expect(screen.getByText("18")).toBeTruthy();
    expect(screen.getAllByText("99.42%").length).toBeGreaterThan(0);
    expect(screen.getByText("+12.5%")).toBeTruthy();
    expect(screen.getByText("-20.0%")).toBeTruthy();
    expect(screen.getAllByText("550 ms").length).toBeGreaterThan(0);
    expect(screen.getByText("No data")).toBeTruthy();
    expect(screen.getByText("PostgreSQL state")).toBeTruthy();
    expect(screen.getByText("Exp. backoff (max 8)")).toBeTruthy();
    expect(screen.getByText("5 awaiting replay")).toBeTruthy();
    expect(screen.getByText("503")).toBeTruthy();
    expect(screen.getByText("1 / 8")).toBeTruthy();
    expect(screen.getByText("Retrying")).toBeTruthy();
    expect(screen.getByText("142 ms")).toBeTruthy();
    expect(screen.queryByText(/Healthy/i)).toBeNull();

    expect(
      screen.getByRole("link", { name: "Add Endpoint" }).getAttribute("href"),
    ).toBe("/dashboard/endpoints#add-endpoint");
    expect(screen.getByRole("link", { name: "Open DLQ" }).getAttribute("href")).toBe(
      "/dashboard/dead-letters",
    );
    expect(
      screen.getByRole("link", { name: "View all deliveries" }).getAttribute("href"),
    ).toBe("/dashboard/deliveries");
  });

  test("switches chart ranges with working tabs and shows empty states", () => {
    const { rerender } = render(
      <OverviewView
        data={makeData()}
        metrics={METRICS}
        recentFailures={[]}
        recentActivity={[]}
        maxAttempts={8}
        windowEndIso={NOW_ISO}
        links={{}}
      />,
    );

    expect(screen.getByRole("img", { name: /last 24h/i })).toBeTruthy();
    const button7d = screen.getByRole("button", { name: "7d" });
    fireEvent.click(button7d);
    expect(button7d.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("img", { name: /last 7d/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "30d" }));
    expect(screen.getByRole("img", { name: /last 30d/i })).toBeTruthy();

    const emptyVolume: AttemptVolumeSeriesDto = {
      range: "24h",
      totalAttempts: 0,
      points: makeVolumeSeries("24h", 24, []).points,
    };
    rerender(
      <OverviewView
        data={makeData({
          volume: {
            "24h": emptyVolume,
            "7d": { ...emptyVolume, range: "7d" },
            "30d": { ...emptyVolume, range: "30d" },
          },
          outcomes: {
            totalSucceeded: 0,
            totalFailed: 0,
            successRate: null,
            points: makeData().outcomes.points.map((point) => ({
              ...point,
              succeeded: 0,
              failed: 0,
            })),
          },
          endpointHealth: [],
        })}
        metrics={{ ...METRICS, queueDepth: 0, openDeadLetterCount: 0 }}
        recentFailures={[]}
        recentActivity={[]}
        maxAttempts={8}
        windowEndIso={NOW_ISO}
        links={{}}
      />,
    );

    // The component keeps its selected range state across rerenders of the same instance.
    expect(screen.getByRole("button", { name: "30d" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "24h" }));
    expect(
      screen.getByText("No delivery attempts in this window"),
    ).toBeTruthy();
    expect(
      screen.getByText("No completed deliveries in this window"),
    ).toBeTruthy();
    expect(screen.getByText("No endpoints yet")).toBeTruthy();
    expect(screen.getByText("No failed deliveries")).toBeTruthy();
    expect(screen.getByText("No deliveries yet")).toBeTruthy();
  });

  test("demo-friendly links stay on-page and never offer Add Endpoint", () => {
    render(
      <OverviewView
        data={makeData()}
        metrics={METRICS}
        recentFailures={[]}
        recentActivity={[]}
        maxAttempts={8}
        windowEndIso={NOW_ISO}
        links={{ deadLetters: "#demo-dead-letters", deliveries: "#demo-deliveries" }}
        windowNote="Demo windows end at the newest demo delivery · 2024-06-15 12:00 UTC"
      />,
    );

    expect(screen.queryByRole("link", { name: "Add Endpoint" })).toBeNull();
    expect(screen.queryByRole("link", { name: "View all" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open DLQ" }).getAttribute("href")).toBe(
      "#demo-dead-letters",
    );
    expect(
      screen.getByRole("link", { name: "View all deliveries" }).getAttribute("href"),
    ).toBe("#demo-deliveries");
    expect(
      screen.getByText(/Demo windows end at the newest demo delivery/),
    ).toBeTruthy();
    for (const link of screen.getAllByRole("link")) {
      expect(link.getAttribute("href")?.startsWith("/dashboard")).toBe(false);
    }
  });
});
