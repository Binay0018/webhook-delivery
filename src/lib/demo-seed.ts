import { createHash } from "node:crypto";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  DemoReceiverMode,
  EndpointStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";

export const DEMO_USER_ID = "demo-user";
export const DEMO_RECEIVER_TOKEN = "demo-receiver-orders-local";

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const ORDERS_ENDPOINT_ID = "demo-endpoint-orders";
const CRM_ENDPOINT_ID = "demo-endpoint-crm";
const BILLING_ENDPOINT_ID = "demo-endpoint-billing";

// Cumulative start offsets (in seconds) for 8 attempts using the default
// ceilings 30s, 60s, 120s, 240s, 480s, 960s and 1920s. Seed data is illustrative.
const ATTEMPT_START_OFFSETS_SECONDS = [0, 30, 90, 210, 450, 930, 1890, 3690];
const DEFAULT_FAILURE_STATUSES = [500, 500, 503, 502, 500, 504, 503, 500];

interface DemoEventDefinition {
  key: string;
  id: string;
  type: string;
  hoursAgo: number;
  payload: Record<string, unknown>;
  crmFinalFailure?: "timeout";
}

const EVENT_DEFINITIONS: DemoEventDefinition[] = [
  {
    key: "order-created",
    id: "demo-event-order-created",
    type: "order.created",
    hoursAgo: 9,
    payload: { id: "ord_1001", customerId: "cus_501", status: "created", total: 4900 },
  },
  {
    key: "order-updated",
    id: "demo-event-order-updated",
    type: "order.updated",
    hoursAgo: 8,
    payload: { id: "ord_1001", customerId: "cus_501", status: "processing", total: 4900 },
  },
  {
    key: "order-fulfilled",
    id: "demo-event-order-fulfilled",
    type: "order.fulfilled",
    hoursAgo: 7,
    payload: { id: "ord_1001", customerId: "cus_501", status: "fulfilled", total: 4900 },
    crmFinalFailure: "timeout",
  },
  {
    key: "invoice-created",
    id: "demo-event-invoice-created",
    type: "invoice.created",
    hoursAgo: 6,
    payload: { id: "inv_2001", orderId: "ord_1001", amountDue: 4900, currency: "usd" },
  },
  {
    key: "invoice-paid",
    id: "demo-event-invoice-paid",
    type: "invoice.paid",
    hoursAgo: 5,
    payload: { id: "inv_2001", orderId: "ord_1001", amountPaid: 4900, currency: "usd" },
  },
  {
    key: "shipment-created",
    id: "demo-event-shipment-created",
    type: "shipment.created",
    hoursAgo: 1,
    payload: { id: "shp_3001", orderId: "ord_1001", carrier: "demo-post", status: "label_created" },
  },
];

export interface DemoSeedSummary {
  userId: string;
  endpointCount: number;
  eventCount: number;
  deliveryCount: number;
  attemptCount: number;
  deadLetterCount: number;
  activeQueueDepth: number;
  pausedCount: number;
}

function payloadBytes(payload: Record<string, unknown>): {
  raw: Uint8Array<ArrayBuffer>;
  hash: string;
  size: number;
} {
  const text = JSON.stringify(payload);
  const buffer = Buffer.from(text, "utf8");
  return {
    raw: Uint8Array.from(buffer),
    hash: createHash("sha256").update(buffer).digest("hex"),
    size: buffer.byteLength,
  };
}

/**
 * Rebuilds the read-only demo tenant. Safe to run repeatedly: only rows owned
 * by demo-user are replaced, and all other tenants are untouched.
 *
 * Workers and the sweeper skip rows where User.isDemo is true, so seeded
 * deliveries, retries and paused counts never produce real HTTP traffic.
 */
export async function seedDemoData(
  prisma: PrismaClient,
  now: Date = new Date(),
): Promise<DemoSeedSummary> {
  const ago = (hours: number): Date => new Date(now.getTime() - hours * HOUR_MS);

  const endpoints: Prisma.EndpointCreateManyInput[] = [
    {
      id: ORDERS_ENDPOINT_ID,
      userId: DEMO_USER_ID,
      name: "Orders webhook",
      url: "https://example.com/webhooks/orders",
      status: EndpointStatus.ACTIVE,
      consecutiveFailures: 0,
      createdAt: ago(24 * 30),
    },
    {
      id: CRM_ENDPOINT_ID,
      userId: DEMO_USER_ID,
      name: "Partner CRM",
      url: "https://example.com/webhooks/crm",
      status: EndpointStatus.AUTO_DISABLED,
      disabledReason: "Auto-disabled after 5 consecutive dead-lettered deliveries",
      consecutiveFailures: 5,
      createdAt: ago(24 * 30),
    },
    {
      id: BILLING_ENDPOINT_ID,
      userId: DEMO_USER_ID,
      name: "Legacy billing",
      url: "https://example.com/webhooks/billing",
      status: EndpointStatus.DISABLED,
      disabledAt: ago(2),
      disabledReason: "Manually disabled while migrating billing providers",
      consecutiveFailures: 0,
      createdAt: ago(24 * 30),
    },
  ];

  const events: Prisma.EventCreateManyInput[] = [];
  const deliveries: Prisma.DeliveryCreateManyInput[] = [];
  const attempts: Prisma.DeliveryAttemptCreateManyInput[] = [];
  const deadLetters: Prisma.DeadLetterCreateManyInput[] = [];

  let crmAutoDisabledAt: Date | undefined;
  let crmLastFailure: { status: number | null; error: string } | undefined;

  EVENT_DEFINITIONS.forEach((definition, eventIndex) => {
    const eventAt = ago(definition.hoursAgo);
    const isRetryEvent = definition.key === "shipment-created";
    const payload = payloadBytes(definition.payload);

    events.push({
      id: definition.id,
      userId: DEMO_USER_ID,
      apiKeyId: null,
      type: definition.type,
      idempotencyKey: `seed-${definition.key}`,
      requestHash: payload.hash,
      payload: payload.raw,
      payloadS3Key: null,
      payloadSize: payload.size,
      createdAt: eventAt,
    });

    // 1) Orders endpoint: succeeds for events 1-5; event 6 has one failed
    //    attempt and a scheduled retry, which contributes to active queue depth.
    const ordersDeliveryId = `demo-delivery-${definition.key}-orders`;
    const ordersLatency = 118 + eventIndex * 9;
    if (!isRetryEvent) {
      const attemptStartedAt = new Date(eventAt.getTime() + 2_000);
      const attemptFinishedAt = new Date(attemptStartedAt.getTime() + ordersLatency);
      deliveries.push({
        id: ordersDeliveryId,
        eventId: definition.id,
        endpointId: ORDERS_ENDPOINT_ID,
        status: DeliveryStatus.SUCCEEDED,
        runNumber: 1,
        replayCount: 0,
        attemptCount: 1,
        nextAttemptAt: attemptFinishedAt,
        lastError: null,
        completedAt: attemptFinishedAt,
        createdAt: eventAt,
        updatedAt: attemptFinishedAt,
      });
      attempts.push({
        id: `demo-attempt-${definition.key}-orders-1`,
        deliveryId: ordersDeliveryId,
        runNumber: 1,
        attemptNumber: 1,
        status: AttemptStatus.SUCCEEDED,
        startedAt: attemptStartedAt,
        finishedAt: attemptFinishedAt,
        latencyMs: ordersLatency,
        responseStatus: 200,
        failureReason: null,
      });
    } else {
      const attemptStartedAt = new Date(eventAt.getTime() + 2_000);
      const attemptFinishedAt = new Date(attemptStartedAt.getTime() + 210);
      deliveries.push({
        id: ordersDeliveryId,
        eventId: definition.id,
        endpointId: ORDERS_ENDPOINT_ID,
        status: DeliveryStatus.PENDING,
        runNumber: 1,
        replayCount: 0,
        attemptCount: 1,
        nextAttemptAt: new Date(now.getTime() + 15 * MINUTE_MS),
        lastError: "HTTP 503",
        completedAt: null,
        createdAt: eventAt,
        updatedAt: attemptFinishedAt,
      });
      attempts.push({
        id: `demo-attempt-${definition.key}-orders-1`,
        deliveryId: ordersDeliveryId,
        runNumber: 1,
        attemptNumber: 1,
        status: AttemptStatus.FAILED,
        startedAt: attemptStartedAt,
        finishedAt: attemptFinishedAt,
        latencyMs: 210,
        responseStatus: 503,
        failureReason: "HTTP_5XX",
      });
    }

    // 2) Partner CRM: events 1-5 exhaust all 8 attempts and dead-letter.
    //    Event 5 is the fifth consecutive dead letter and auto-disables it.
    //    Event 6 arrives after auto-disable and stays PENDING (paused).
    const crmDeliveryId = `demo-delivery-${definition.key}-crm`;
    if (!isRetryEvent) {
      let lastFinishedAt = eventAt;
      let finalStatus: number | null = null;
      let finalError = "HTTP 500";

      ATTEMPT_START_OFFSETS_SECONDS.forEach((offsetSeconds, attemptIndex) => {
        const attemptNumber = attemptIndex + 1;
        const isTimeout =
          definition.crmFinalFailure === "timeout" && attemptNumber === 8;
        const responseStatus = isTimeout
          ? null
          : (DEFAULT_FAILURE_STATUSES[attemptIndex] ?? 500);
        const latencyMs = isTimeout ? 5_000 : 140 + attemptIndex * 55 + eventIndex * 10;
        const startedAt = new Date(eventAt.getTime() + offsetSeconds * 1000);
        const finishedAt = new Date(startedAt.getTime() + latencyMs);
        const failureReason = isTimeout ? "TIMEOUT" : "HTTP_5XX";
        const errorMessage = isTimeout
          ? "Request timed out after 5000ms"
          : `HTTP ${responseStatus}`;

        attempts.push({
          id: `demo-attempt-${definition.key}-crm-${attemptNumber}`,
          deliveryId: crmDeliveryId,
          runNumber: 1,
          attemptNumber,
          status: AttemptStatus.FAILED,
          startedAt,
          finishedAt,
          latencyMs,
          responseStatus,
          failureReason,
        });

        lastFinishedAt = finishedAt;
        finalStatus = responseStatus;
        finalError = errorMessage;
      });

      deliveries.push({
        id: crmDeliveryId,
        eventId: definition.id,
        endpointId: CRM_ENDPOINT_ID,
        status: DeliveryStatus.DEAD_LETTER,
        runNumber: 1,
        replayCount: 0,
        attemptCount: 8,
        nextAttemptAt: lastFinishedAt,
        lastError: finalError,
        completedAt: lastFinishedAt,
        createdAt: eventAt,
        updatedAt: lastFinishedAt,
      });

      deadLetters.push({
        id: `demo-dead-letter-${definition.key}`,
        deliveryId: crmDeliveryId,
        runNumber: 1,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
        lastResponseStatus: finalStatus,
        lastError: finalError,
        archiveS3Key: null,
        createdAt: lastFinishedAt,
        replayedAt: null,
        replayedByUserId: null,
      });

      crmLastFailure = { status: finalStatus, error: finalError };
      if (eventIndex === 4) {
        crmAutoDisabledAt = lastFinishedAt;
      }
    } else {
      deliveries.push({
        id: crmDeliveryId,
        eventId: definition.id,
        endpointId: CRM_ENDPOINT_ID,
        status: DeliveryStatus.PENDING,
        runNumber: 1,
        replayCount: 0,
        attemptCount: 0,
        nextAttemptAt: eventAt,
        lastError: null,
        completedAt: null,
        createdAt: eventAt,
        updatedAt: eventAt,
      });
    }

    // 3) Legacy billing is manually disabled: every delivery stays PENDING
    //    (paused) and has no attempts.
    const billingDeliveryId = `demo-delivery-${definition.key}-billing`;
    deliveries.push({
      id: billingDeliveryId,
      eventId: definition.id,
      endpointId: BILLING_ENDPOINT_ID,
      status: DeliveryStatus.PENDING,
      runNumber: 1,
      replayCount: 0,
      attemptCount: 0,
      nextAttemptAt: eventAt,
      lastError: null,
      completedAt: null,
      createdAt: eventAt,
      updatedAt: eventAt,
    });
  });

  const crm = endpoints.find((endpoint) => endpoint.id === CRM_ENDPOINT_ID);
  if (crm) {
    crm.disabledAt = crmAutoDisabledAt ?? now;
    crm.disabledReason ??= crmLastFailure
      ? `Auto-disabled after 5 consecutive dead-lettered deliveries (last error: ${crmLastFailure.error})`
      : "Auto-disabled after 5 consecutive dead-lettered deliveries";
  }

  const summary = await prisma.$transaction(async (tx) => {
    // User -> Endpoint -> Delivery is protected by Restrict on Delivery.endpoint,
    // so remove this tenant's events (which cascade to deliveries/attempts/DLQ)
    // before replacing its endpoints. No other tenant's rows are touched.
    await tx.event.deleteMany({ where: { userId: DEMO_USER_ID } });
    await tx.demoReceiver.deleteMany({ where: { userId: DEMO_USER_ID } });
    await tx.endpoint.deleteMany({ where: { userId: DEMO_USER_ID } });
    await tx.apiKey.deleteMany({ where: { userId: DEMO_USER_ID } });
    await tx.session.deleteMany({ where: { userId: DEMO_USER_ID } });
    await tx.account.deleteMany({ where: { userId: DEMO_USER_ID } });

    await tx.user.upsert({
      where: { id: DEMO_USER_ID },
      update: {
        name: "Demo User",
        email: "demo@example.com",
        emailVerified: true,
        image: null,
        isDemo: true,
      },
      create: {
        id: DEMO_USER_ID,
        name: "Demo User",
        email: "demo@example.com",
        emailVerified: true,
        image: null,
        isDemo: true,
        createdAt: ago(24 * 30),
      },
    });

    await tx.endpoint.createMany({ data: endpoints });
    await tx.demoReceiver.create({
      data: {
        id: "demo-receiver",
        userId: DEMO_USER_ID,
        endpointId: ORDERS_ENDPOINT_ID,
        token: DEMO_RECEIVER_TOKEN,
        mode: DemoReceiverMode.SUCCESS,
        createdAt: ago(24 * 30),
      },
    });
    await tx.event.createMany({ data: events });
    await tx.delivery.createMany({ data: deliveries });
    await tx.deliveryAttempt.createMany({ data: attempts });
    await tx.deadLetter.createMany({ data: deadLetters });

    const activeQueueDepth = deliveries.filter(
      (delivery) =>
        delivery.status === DeliveryStatus.PENDING &&
        delivery.endpointId === ORDERS_ENDPOINT_ID,
    ).length;
    const pausedCount = deliveries.filter(
      (delivery) =>
        delivery.status === DeliveryStatus.PENDING &&
        delivery.endpointId !== ORDERS_ENDPOINT_ID,
    ).length;

    return {
      userId: DEMO_USER_ID,
      endpointCount: endpoints.length,
      eventCount: events.length,
      deliveryCount: deliveries.length,
      attemptCount: attempts.length,
      deadLetterCount: deadLetters.length,
      activeQueueDepth,
      pausedCount,
    } satisfies DemoSeedSummary;
  });

  return summary;
}
