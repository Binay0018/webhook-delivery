import "dotenv/config";
import { defineConfig } from "prisma/config";

// Prisma 7.10+ looks for prisma7.config.ts. The datasource URL lives here,
// not in prisma/schema.prisma, and .env files are not loaded automatically.
// The empty-string fallback lets `prisma generate` run on CI/Vercel without
// database credentials; migration commands still require a real URL.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  datasource: {
    url: process.env.DATABASE_URL ?? "",
  },
});
