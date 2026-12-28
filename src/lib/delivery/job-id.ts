/**
 * The one and only place that formats BullMQ job IDs for deliveries.
 *
 * BullMQ uses ":" internally to separate its Redis key namespaces
 * (for example "bull:queueName:jobId"), so custom job IDs must never contain
 * ":". Enqueue, worker and sweeper all call this helper.
 */
export function buildDeliveryJobId(deliveryId: string, runNumber: number): string {
  if (deliveryId.length === 0) {
    throw new RangeError("deliveryId must not be empty");
  }
  if (deliveryId.includes(":")) {
    throw new RangeError("deliveryId must not contain ':'");
  }
  if (!Number.isInteger(runNumber) || runNumber < 1) {
    throw new RangeError("runNumber must be a positive integer");
  }

  return `delivery-${deliveryId}-run-${runNumber}`;
}
