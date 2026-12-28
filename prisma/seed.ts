import "dotenv/config";
import { createPrismaClient } from "../src/lib/prisma-client";
import { seedDemoData } from "../src/lib/demo-seed";

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run the seed script");
  }

  const prisma = createPrismaClient(databaseUrl, { maxConnections: 2 });

  try {
    const summary = await seedDemoData(prisma);
    console.log("Demo tenant seeded (read-only fixture; workers and sweeper skip it):");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error("Seeding failed:", error);
  process.exitCode = 1;
});
