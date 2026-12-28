import {
  afterAll,
  beforeAll,
  describe,
  expect,
  test,
} from "@jest/globals";
import {
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import {
  DEMO_RECEIVER_TOKEN,
  DEMO_USER_ID,
  seedDemoData,
} from "@/lib/demo-seed";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

let prisma: PrismaClient;

beforeAll(() => {
  const env = getIntegrationEnv();
  prisma = createPrismaClient(env.databaseUrl, { maxConnections: 2 });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("seedDemoData", () => {
  test("seeds an idempotent, read-only demo tenant with coherent counts", async () => {
    const now = new Date();
    await seedDemoData(prisma, now);
    const secondRun = await seedDemoData(prisma, now);

    expect(secondRun).toEqual({
      userId: DEMO_USER_ID,
      endpointCount: 3,
      eventCount: 6,
      deliveryCount: 18,
      attemptCount: 46,
      deadLetterCount: 5,
      activeQueueDepth: 1,
      pausedCount: 7,
    });

    const user = await prisma.user.findUniqueOrThrow({
      where: { id: DEMO_USER_ID },
    });
    expect(user.isDemo).toBe(true);
    expect(user.emailVerified).toBe(true);

    const endpoints = await prisma.endpoint.findMany({
      where: { userId: DEMO_USER_ID },
      orderBy: { name: "asc" },
    });
    expect(endpoints).toHaveLength(3);

    const active = endpoints.filter((e) => e.status === EndpointStatus.ACTIVE);
    const disabled = endpoints.filter((e) => e.status === EndpointStatus.DISABLED);
    const autoDisabled = endpoints.filter(
      (e) => e.status === EndpointStatus.AUTO_DISABLED,
    );

    expect(active).toHaveLength(1);
    expect(disabled).toHaveLength(1);
    expect(autoDisabled).toHaveLength(1);

    const crm = autoDisabled[0];
    expect(crm.name).toBe("Partner CRM");
    expect(crm.consecutiveFailures).toBe(5);
    expect(crm.disabledAt).toBeInstanceOf(Date);
    expect(crm.disabledReason).toContain("Auto-disabled after 5 consecutive");

    const receiver = await prisma.demoReceiver.findUniqueOrThrow({
      where: { userId: DEMO_USER_ID },
    });
    expect(receiver.token).toBe(DEMO_RECEIVER_TOKEN);
    expect(receiver.endpointId).toBe(active[0].id);

    const openDeadLetters = await prisma.deadLetter.count({
      where: {
        status: DeadLetterStatus.OPEN,
        delivery: { event: { userId: DEMO_USER_ID } },
      },
    });
    expect(openDeadLetters).toBe(5);

    const activeQueueDepth = await prisma.delivery.count({
      where: {
        status: DeliveryStatus.PENDING,
        endpoint: { status: EndpointStatus.ACTIVE },
        event: { userId: DEMO_USER_ID },
      },
    });
    const pausedCount = await prisma.delivery.count({
      where: {
        status: DeliveryStatus.PENDING,
        endpoint: {
          status: { in: [EndpointStatus.DISABLED, EndpointStatus.AUTO_DISABLED] },
        },
        event: { userId: DEMO_USER_ID },
      },
    });
    expect(activeQueueDepth).toBe(1);
    expect(pausedCount).toBe(7);

    const deliveryCount = await prisma.delivery.count({
      where: { event: { userId: DEMO_USER_ID } },
    });
    const attemptCount = await prisma.deliveryAttempt.count({
      where: { delivery: { event: { userId: DEMO_USER_ID } } },
    });
    expect(deliveryCount).toBe(18);
    expect(attemptCount).toBe(46);
  });
});
