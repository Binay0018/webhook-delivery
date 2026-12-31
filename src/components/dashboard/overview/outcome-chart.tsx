import { Card, EmptyState } from "@/components/ui/primitives";
import { formatInteger, formatPercent } from "@/lib/observability/overview-format";
import type { OutcomeSeriesDto } from "@/lib/observability/overview";

function bucketLabel(index: number, count: number): string {
  if (index >= count - 1) return "Now";
  return `${(count - 1 - index) * 4}h ago`;
}

export function OutcomeChart({ outcomes }: { outcomes: OutcomeSeriesDto }) {
  const total = outcomes.totalSucceeded + outcomes.totalFailed;
  const successRate = outcomes.successRate ?? 0;
  const failureRate = total > 0 ? 1 - successRate : 0;
  const maxBucketTotal = Math.max(
    1,
    ...outcomes.points.map((point) => point.succeeded + point.failed),
  );

  return (
    <Card className="flex h-full flex-col p-5 sm:p-6">
      <div>
        <h2 className="text-[15px] font-semibold text-foreground">Success vs failure</h2>
        <p className="mt-1 text-xs text-muted">Outcome distribution over the 24h window</p>
      </div>

      {total === 0 ? (
        <div className="mt-5 flex flex-1 items-center justify-center">
          <EmptyState
            title="No completed deliveries in this window"
            description="Succeeded and dead-lettered deliveries appear here once delivery attempts finish."
          />
        </div>
      ) : (
        <>
          <div className="mt-7">
            <div
              className="flex h-2.5 w-full overflow-hidden rounded-full bg-panel-muted"
              role="img"
              aria-label={`${formatPercent(successRate)} succeeded, ${formatPercent(failureRate)} failed`}
            >
              <div className="bg-success" style={{ width: `${successRate * 100}%` }} />
              <div className="bg-danger" style={{ width: `${failureRate * 100}%` }} />
            </div>
          </div>

          <div className="mt-8 flex flex-1 items-end gap-2.5 sm:gap-3">
            {outcomes.points.map((point, index) => {
              const bucketTotal = point.succeeded + point.failed;
              const heightPercent = (bucketTotal / maxBucketTotal) * 100;
              const failedShare = bucketTotal > 0 ? point.failed / bucketTotal : 0;
              const succeededShare = bucketTotal > 0 ? point.succeeded / bucketTotal : 0;
              return (
                <div key={point.start} className="flex min-w-0 flex-1 flex-col items-center gap-2">
                  <div className="flex h-36 w-full items-end">
                    <div
                      className="flex w-full flex-col-reverse overflow-hidden rounded-t-md"
                      style={{ height: `${heightPercent}%` }}
                      title={`${bucketLabel(index, outcomes.points.length)}: ${formatInteger(point.succeeded)} succeeded, ${formatInteger(point.failed)} failed`}
                    >
                      {point.succeeded > 0 ? (
                        <div
                          className="w-full bg-success"
                          style={{ height: `${succeededShare * 100}%` }}
                        />
                      ) : null}
                      {point.failed > 0 ? (
                        <div
                          className="w-full bg-danger"
                          style={{ height: `${failedShare * 100}%` }}
                        />
                      ) : null}
                    </div>
                  </div>
                  <span className="truncate text-[11px] text-muted">
                    {bucketLabel(index, outcomes.points.length)}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4 text-xs text-muted">
            <span className="inline-flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-success" aria-hidden="true" />
              Succeeded
              <span className="font-semibold text-foreground">{formatPercent(successRate, 2)}</span>
            </span>
            <span className="inline-flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-danger" aria-hidden="true" />
              Failed
              <span className="font-semibold text-foreground">{formatPercent(failureRate, 2)}</span>
            </span>
          </div>
        </>
      )}
    </Card>
  );
}
