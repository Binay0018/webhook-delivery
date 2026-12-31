"use client";

import { useState } from "react";
import { Card, EmptyState } from "@/components/ui/primitives";
import {
  OVERVIEW_RANGES,
  buildLineChartGeometry,
  chartTickIndices,
  formatCompactCount,
  rangeBucketLabel,
} from "@/lib/observability/overview-format";
import type {
  AttemptVolumeSeriesDto,
  OverviewRange,
} from "@/lib/observability/overview";

const CHART = {
  width: 760,
  height: 264,
  paddingX: 54,
  paddingTop: 18,
  paddingBottom: 34,
} as const;

const RANGE_LABELS: Record<OverviewRange, string> = {
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
};

export function VolumeChart({
  series,
}: {
  series: Record<OverviewRange, AttemptVolumeSeriesDto>;
}) {
  const [range, setRange] = useState<OverviewRange>("24h");
  const data = series[range];
  const values = data.points.map((point) => point.count);
  const geometry = buildLineChartGeometry(values, CHART);
  const ticks = chartTickIndices(data.points.length);
  const baseline = CHART.height - CHART.paddingBottom;

  return (
    <Card className="flex h-full flex-col p-5 sm:p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-[15px] font-semibold text-foreground">Delivery volume</h2>
          <p className="mt-1 text-xs text-muted">Outbound delivery attempts per interval</p>
        </div>
        <div
          role="group"
          aria-label="Delivery volume range"
          className="inline-flex w-fit rounded-xl border border-line bg-panel-muted p-1"
        >
          {OVERVIEW_RANGES.map((option) => {
            const active = option === range;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                onClick={() => setRange(option)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  active
                    ? "bg-accent text-white shadow-[0_8px_20px_rgba(108,92,231,0.3)]"
                    : "text-muted hover:text-foreground"
                }`}
              >
                {RANGE_LABELS[option]}
              </button>
            );
          })}
        </div>
      </div>

      {data.totalAttempts === 0 ? (
        <div className="mt-5 flex flex-1 items-center justify-center">
          <EmptyState
            title="No delivery attempts in this window"
            description="Attempts appear here after the worker dispatches a delivery for the selected range."
          />
        </div>
      ) : (
        <div className="mt-5 flex-1">
          <svg
            viewBox={`0 0 ${CHART.width} ${CHART.height}`}
            className="h-auto w-full overflow-visible"
            role="img"
            aria-label={`Delivery attempts over the last ${range}: ${data.totalAttempts} total attempts`}
          >
            <defs>
              <linearGradient id="volume-area-gradient" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent-strong)" stopOpacity="0.28" />
                <stop offset="100%" stopColor="var(--accent-strong)" stopOpacity="0" />
              </linearGradient>
            </defs>

            {geometry.yTicks.map((tick) => {
              const y =
                CHART.paddingTop +
                (CHART.height - CHART.paddingTop - CHART.paddingBottom) -
                (tick / geometry.yMax) *
                  (CHART.height - CHART.paddingTop - CHART.paddingBottom);
              return (
                <g key={tick}>
                  <line
                    x1={CHART.paddingX}
                    x2={CHART.width - CHART.paddingX}
                    y1={y}
                    y2={y}
                    stroke="rgba(148,163,204,0.14)"
                    strokeWidth="1"
                  />
                  <text
                    x={0}
                    y={y + 4}
                    fill="var(--muted)"
                    fontSize="11"
                    textAnchor="start"
                  >
                    {formatCompactCount(tick)}
                  </text>
                </g>
              );
            })}

            <path d={geometry.areaPath} fill="url(#volume-area-gradient)" />
            <path
              d={geometry.path}
              fill="none"
              stroke="var(--accent-strong)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />

            {geometry.points.map((point, index) => {
              const showDot = ticks.includes(index) || index === geometry.points.length - 1;
              if (!showDot) return null;
              return (
                <circle
                  key={data.points[index]?.start ?? index}
                  cx={point.x}
                  cy={point.y}
                  r={index === geometry.points.length - 1 ? 4 : 3}
                  fill="var(--background)"
                  stroke="var(--accent-strong)"
                  strokeWidth="2.5"
                />
              );
            })}

            {ticks.map((index) => {
              const point = geometry.points[index];
              if (!point) return null;
              const anchor =
                index === 0 ? "start" : index === data.points.length - 1 ? "end" : "middle";
              return (
                <text
                  key={`label-${index}`}
                  x={point.x}
                  y={baseline + 24}
                  fill="var(--muted)"
                  fontSize="11"
                  textAnchor={anchor}
                >
                  {rangeBucketLabel(range, index, data.points.length)}
                </text>
              );
            })}
          </svg>
        </div>
      )}
    </Card>
  );
}
