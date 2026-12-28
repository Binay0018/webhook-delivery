import { Queue, type JobsOptions } from "bullmq";
import type Redis from "ioredis";
import { buildDeliveryJobId } from "@/lib/delivery/job-id";

export const DELIVERY_QUEUE_NAME = "webhook-delivery";
export const DELIVERY_JOB_NAME = "deliver-webhook";

export interface DeliveryJobData {
  deliveryId: string;
  runNumber: number;
}

/**
 * One BullMQ activation equals one HTTP attempt. Retries are scheduled from
 * PostgreSQL state by the worker (moveToDelayed), so BullMQ's own attempts
 * counter stays at 1 and the database remains the source of truth.
 */
export const DELIVERY_JOB_OPTIONS = {
  attempts: 1,
  removeOnComplete: { count: 1_000 },
  removeOnFail: { count: 5_000 },
} satisfies JobsOptions;

export function createDeliveryQueue(connection: Redis, prefix = "bull"): Queue<DeliveryJobData> {
  return new Queue<DeliveryJobData>(DELIVERY_QUEUE_NAME, {
    connection,
    prefix,
    defaultJobOptions: DELIVERY_JOB_OPTIONS,
  });
}

export type DeliveryQueueAdd = Pick<Queue<DeliveryJobData>, "add">;

/**
 * Enqueue one BullMQ job with its deterministic ID. Only the worker process
 * (dispatcher/sweeper) calls this; the Vercel web app never imports it. The
 * database row is the source of truth, so duplicate adds with the same job ID
 * are harmless.
 */
export async function enqueueDeliveryJob(
  queue: DeliveryQueueAdd,
  delivery: DeliveryJobData,
): Promise<void> {
  const jobId = buildDeliveryJobId(delivery.deliveryId, delivery.runNumber);

  await queue.add(
    DELIVERY_JOB_NAME,
    { deliveryId: delivery.deliveryId, runNumber: delivery.runNumber },
    { ...DELIVERY_JOB_OPTIONS, jobId },
  );
}
