export interface VolumeBucket {
  label: string;
  total: number;
  succeeded: number;
  failed: number;
}

export interface OverviewChartsProps {
  buckets: VolumeBucket[];
  totalSucceededAttempts: number;
  totalFailedAttempts: number;
}

export function OverviewCharts({
  buckets,
  totalSucceededAttempts,
  totalFailedAttempts,
}: OverviewChartsProps) {
  const totalAttempts = totalSucceededAttempts + totalFailedAttempts;
  const succeededPct =
    totalAttempts > 0 ? (totalSucceededAttempts / totalAttempts) * 100 : 0;
  const failedPct =
    totalAttempts > 0 ? (totalFailedAttempts / totalAttempts) * 100 : 0;

  const maxBucket = Math.max(1, ...buckets.map((b) => b.total));
  const width = 560;
  const height = 160;
  const padX = 16;
  const padY = 14;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const points = buckets.map((bucket, idx) => {
    const x =
      buckets.length <= 1
        ? padX + plotW / 2
        : padX + (idx / (buckets.length - 1)) * plotW;
    const y = padY + plotH - (bucket.total / maxBucket) * plotH;
    return { x, y, ...bucket };
  });

  const polylinePoints = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPoints =
    points.length > 0
      ? `${points[0].x.toFixed(1)},${(padY + plotH).toFixed(1)} ${polylinePoints} ${points[points.length - 1].x.toFixed(1)},${(padY + plotH).toFixed(1)}`
      : "";

  return (
    <section className="grid gap-4 lg:grid-cols-3">
      {/* Delivery Volume Chart */}
      <div className="rounded-xl border border-slate-800/90 bg-[#0f1624] p-5 lg:col-span-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-white">Delivery Volume</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Outbound webhook dispatch attempts across recent intervals
            </p>
          </div>
          <span className="rounded-md border border-slate-800 bg-[#090d16] px-2.5 py-1 font-mono text-[11px] text-slate-300">
            {totalAttempts} attempts
          </span>
        </div>

        {buckets.length === 0 || totalAttempts === 0 ? (
          <div className="mt-6 flex h-44 items-center justify-center rounded-lg border border-dashed border-slate-800 text-xs text-slate-500">
            No delivery attempts recorded yet.
          </div>
        ) : (
          <div className="mt-4">
            <svg
              viewBox={`0 0 ${width} ${height}`}
              className="h-44 w-full overflow-visible"
              role="img"
              aria-label="Delivery volume chart"
            >
              <defs>
                <linearGradient id="volumeFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#6366f1" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#6366f1" stopOpacity="0" />
                </linearGradient>
              </defs>

              {[0, 0.5, 1].map((ratio) => {
                const y = padY + plotH * (1 - ratio);
                return (
                  <line
                    key={ratio}
                    x1={padX}
                    x2={width - padX}
                    y1={y}
                    y2={y}
                    stroke="#1e293b"
                    strokeDasharray="3 3"
                    strokeWidth="1"
                  />
                );
              })}

              {areaPoints ? <polygon points={areaPoints} fill="url(#volumeFill)" /> : null}
              {polylinePoints ? (
                <polyline
                  fill="none"
                  stroke="#6366f1"
                  strokeWidth="2.2"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  points={polylinePoints}
                />
              ) : null}

              {points.map((p) => (
                <circle
                  key={p.label}
                  cx={p.x}
                  cy={p.y}
                  r="3"
                  fill="#0f1624"
                  stroke="#818cf8"
                  strokeWidth="1.8"
                >
                  <title>{`${p.label}: ${p.total} attempts`}</title>
                </circle>
              ))}
            </svg>

            <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-slate-500">
              {buckets.map((b) => (
                <span key={b.label}>{b.label}</span>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Success vs Failure Distribution */}
      <div className="flex flex-col justify-between rounded-xl border border-slate-800/90 bg-[#0f1624] p-5">
        <div>
          <h2 className="text-sm font-semibold text-white">Success vs Failure</h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Attempt outcome distribution
          </p>

          <div className="mt-5 h-2 w-full overflow-hidden rounded-full bg-slate-800">
            {totalAttempts > 0 ? (
              <div className="flex h-full w-full">
                <div
                  className="bg-emerald-400"
                  style={{ width: `${succeededPct}%` }}
                />
                <div
                  className="bg-rose-400"
                  style={{ width: `${failedPct}%` }}
                />
              </div>
            ) : null}
          </div>

          {buckets.length > 0 && totalAttempts > 0 ? (
            <div className="mt-6 grid grid-cols-6 items-end gap-2 h-24">
              {buckets.slice(-6).map((bucket) => {
                const totalH = Math.max(8, Math.round((bucket.total / maxBucket) * 80));
                const succH =
                  bucket.total > 0
                    ? Math.round((bucket.succeeded / bucket.total) * totalH)
                    : 0;
                const failH = totalH - succH;
                return (
                  <div key={bucket.label} className="flex flex-col items-center gap-1.5">
                    <div className="flex w-full flex-col justify-end overflow-hidden rounded-t bg-slate-800/40">
                      {failH > 0 ? (
                        <div className="w-full bg-rose-400/90" style={{ height: `${failH}px` }} />
                      ) : null}
                      {succH > 0 ? (
                        <div className="w-full bg-emerald-400/90" style={{ height: `${succH}px` }} />
                      ) : null}
                    </div>
                    <span className="font-mono text-[10px] text-slate-500">
                      {bucket.label}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="mt-6 flex h-24 items-center justify-center rounded-lg border border-dashed border-slate-800 text-xs text-slate-500">
              No attempts yet
            </div>
          )}
        </div>

        <div className="mt-5 flex items-center justify-between border-t border-slate-800/80 pt-3 text-xs">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            <span className="text-slate-400">Succeeded</span>
            <span className="font-mono font-medium text-white">
              {totalAttempts > 0 ? `${succeededPct.toFixed(1)}%` : "—"}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-rose-400" />
            <span className="text-slate-400">Failed</span>
            <span className="font-mono font-medium text-white">
              {totalAttempts > 0 ? `${failedPct.toFixed(1)}%` : "—"}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
