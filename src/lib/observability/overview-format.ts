import type { OverviewRange } from "@/lib/observability/overview";

/** Client-safe range list; the server data layer owns the bucket config. */
export const OVERVIEW_RANGES: readonly OverviewRange[] = ["24h", "7d", "30d"];

const INTEGER_FORMATTER = new Intl.NumberFormat("en-US");

export type DeltaTone = "positive" | "negative" | "neutral" | "none";

export type DeliveryStatusValue = "PENDING" | "SUCCEEDED" | "DEAD_LETTER";

export interface DeliveryStatusInput {
  status: DeliveryStatusValue;
  isPaused: boolean;
  attemptCount: number;
}

export interface ChartPoint {
  x: number;
  y: number;
}

export interface LineChartGeometry {
  points: ChartPoint[];
  yMax: number;
  yTicks: number[];
  path: string;
  areaPath: string;
}

export function formatInteger(value: number): string {
  return INTEGER_FORMATTER.format(value);
}

export function formatPercent(rate: number | null, fractionDigits = 2): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(fractionDigits)}%`;
}

export function formatLatencyMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${formatInteger(Math.round(value))} ms`;
}

function signed(value: number, digits: number): string {
  const rounded = Number(value.toFixed(digits));
  if (Object.is(rounded, -0) || rounded === 0) return (0).toFixed(digits);
  return `${rounded > 0 ? "+" : "-"}${Math.abs(rounded).toFixed(digits)}`;
}

export function formatSignedPercent(value: number | null, digits = 1): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  return `${signed(value, digits)}%`;
}

export function formatSignedPoints(value: number | null, digits = 2): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  return `${signed(value, digits)} pp`;
}

export function formatSignedMs(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded === 0) return "0 ms";
  return `${rounded > 0 ? "+" : "-"}${formatInteger(Math.abs(rounded))} ms`;
}

/**
 * Tone for a delta. For most metrics an increase is "positive"; pass
 * lowerIsBetter=true for failure counts and latency.
 */
export function deltaTone(value: number | null, lowerIsBetter = false): DeltaTone {
  if (value === null || !Number.isFinite(value)) return "none";
  if (value === 0) return "neutral";
  const good = lowerIsBetter ? value < 0 : value > 0;
  return good ? "positive" : "negative";
}

export function formatRelativeTime(iso: string, nowIso: string): string {
  const date = new Date(iso);
  const now = new Date(nowIso);
  if (Number.isNaN(date.getTime()) || Number.isNaN(now.getTime())) return "—";
  const seconds = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function deliveryStatusLabel(input: DeliveryStatusInput): {
  label: string;
  tone: "success" | "warning" | "danger" | "neutral";
} {
  if (input.status === "SUCCEEDED") return { label: "Succeeded", tone: "success" };
  if (input.status === "DEAD_LETTER") return { label: "Failed", tone: "danger" };
  if (input.isPaused) return { label: "Paused", tone: "neutral" };
  if (input.attemptCount > 0) return { label: "Retrying", tone: "warning" };
  return { label: "Pending", tone: "neutral" };
}

export function failureLabel(
  attempt: { responseStatus: number | null; failureReason: string | null } | null,
): string {
  if (!attempt) return "Failed";
  if (attempt.responseStatus !== null) return String(attempt.responseStatus);
  if (attempt.failureReason?.toUpperCase().includes("TIMEOUT")) return "Timeout";
  return "Failed";
}

export function rangeBucketLabel(
  range: OverviewRange,
  index: number,
  count: number,
): string {
  if (index >= count - 1) return "Now";
  const remaining = count - index;
  return range === "24h" ? `${remaining}h ago` : `${remaining}d ago`;
}

export function chartTickIndices(count: number): number[] {
  if (count <= 1) return count === 1 ? [0] : [];
  if (count <= 6) return Array.from({ length: count }, (_, index) => index);
  return [
    0,
    Math.round(count * 0.25),
    Math.round(count * 0.5),
    Math.round(count * 0.75),
    count - 1,
  ];
}

function niceStep(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const magnitude = 10 ** exponent;
  const fraction = value / magnitude;
  const nice =
    fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * magnitude;
}

export function formatCompactCount(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (Math.abs(value) >= 1_000_000) {
    return `${Number((value / 1_000_000).toFixed(1))}M`;
  }
  if (Math.abs(value) >= 1_000) {
    return `${Number((value / 1_000).toFixed(1))}k`;
  }
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

export function buildSmoothPath(points: ChartPoint[]): string {
  if (points.length === 0) return "";
  const first = points[0];
  let path = `M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`;
  if (points.length === 1) return path;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    const controlX = ((previous.x + current.x) / 2).toFixed(2);
    path += ` C ${controlX} ${previous.y.toFixed(2)}, ${controlX} ${current.y.toFixed(2)}, ${current.x.toFixed(2)} ${current.y.toFixed(2)}`;
  }
  return path;
}

export function buildLineChartGeometry(
  values: number[],
  options: { width: number; height: number; paddingX: number; paddingTop: number; paddingBottom: number },
): LineChartGeometry {
  const rawMax = values.length > 0 ? Math.max(...values) : 0;
  const step = Math.max(1, niceStep(rawMax / 4));
  const yMax = step * 4;
  const yTicks = [0, 1, 2, 3, 4].map((index) => index * step);
  const plotWidth = options.width - options.paddingX * 2;
  const plotHeight = options.height - options.paddingTop - options.paddingBottom;
  const baseline = options.paddingTop + plotHeight;

  const points = values.map((value, index) => {
    const x =
      values.length <= 1
        ? options.paddingX + plotWidth / 2
        : options.paddingX + (index / (values.length - 1)) * plotWidth;
    const y = options.paddingTop + plotHeight - (Math.max(0, value) / yMax) * plotHeight;
    return { x, y };
  });

  const path = buildSmoothPath(points);
  const firstPoint = points[0];
  const lastPoint = points[points.length - 1];
  const areaPath =
    points.length > 0 && firstPoint && lastPoint
      ? `${path} L ${lastPoint.x.toFixed(2)} ${baseline.toFixed(2)} L ${firstPoint.x.toFixed(2)} ${baseline.toFixed(2)} Z`
      : "";

  return { points, yMax, yTicks, path, areaPath };
}
