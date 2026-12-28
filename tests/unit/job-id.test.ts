import { describe, expect, test } from "@jest/globals";
import { buildDeliveryJobId } from "@/lib/delivery/job-id";

describe("buildDeliveryJobId", () => {
  test("uses delivery-<deliveryId>-run-<runNumber>", () => {
    const jobId = buildDeliveryJobId("a1b2c3d4-e5f6-4789-8abc-def012345678", 3);

    expect(jobId).toBe("delivery-a1b2c3d4-e5f6-4789-8abc-def012345678-run-3");
  });

  test("never emits a colon, because BullMQ reserves ':' for Redis keys", () => {
    const ids = [
      buildDeliveryJobId("delivery-id", 1),
      buildDeliveryJobId("67f1c1c4-2ad0-4ac2-9c5b-7cc0b3bd9a11", 12),
      buildDeliveryJobId("demo-delivery-order-created-orders", 2),
    ];

    for (const jobId of ids) {
      expect(jobId).not.toContain(":");
      expect(jobId.startsWith("delivery-")).toBe(true);
    }
  });

  test("rejects a deliveryId containing a colon instead of silently mangling it", () => {
    expect(() => buildDeliveryJobId("bad:id", 1)).toThrow(/must not contain ':'/);
  });

  test("rejects an empty deliveryId", () => {
    expect(() => buildDeliveryJobId("", 1)).toThrow(/must not be empty/);
  });

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid runNumber %p",
    (runNumber) => {
      expect(() => buildDeliveryJobId("delivery-id", runNumber)).toThrow(
        /runNumber must be a positive integer/,
      );
    },
  );
});
