import type { Queue } from "bullmq";
import { buildDeliveryJobId } from "@/lib/delivery/job-id";
import { enqueueDeliveryJob, type DeliveryJobData } from "@/worker/queue";

export type EnsureDeliveryJobQueue = Pick<Queue<DeliveryJobData>, "getJob" | "add">;

/**
 * Shared helper used by BOTH the outbox dispatcher and the sweeper.
 *
 * BullMQ ignores Queue.add() when a job with the same ID already exists, even
 * if that job is completed or failed and retained for history. This helper:
 *   - missing job -> adds with deterministic ID
 *   - completed/failed retained job -> removes, then re-adds
 *   - waiting/delayed/active/waiting-children -> skips
 */
export async function ensureDeliveryJob(
  queue: EnsureDeliveryJobQueue,
  delivery: DeliveryJobData,
): Promise<"added" | "replaced" | "skipped"> {
  const jobId = buildDeliveryJobId(delivery.deliveryId, delivery.runNumber);
  const existing = await queue.getJob(jobId);

  if (!existing) {
    await enqueueDeliveryJob(queue, delivery);
    return "added";
  }

  const state = await existing.getState();
  if (state !== "completed" && state !== "failed") {
    return "skipped";
  }

  try {
    await existing.remove();
  } catch (error) {
    // Auto-removal may have won the race. If the job is really gone, adding a
    // fresh one below is correct. If it is still retained or became active,
    // leave it for the next tick instead of masking the failure.
    const current = await queue.getJob(jobId);
    if (current) {
      const currentState = await current.getState();
      if (currentState === "completed" || currentState === "failed") {
        throw error;
      }
      return "skipped";
    }
  }

  await enqueueDeliveryJob(queue, delivery);
  return "replaced";
}
