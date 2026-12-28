// Runs before each test file: points Prisma at a "_test" database.
const raw = process.env.DATABASE_URL;
if (!raw) throw new Error("DATABASE_URL is not set");

const url = new URL(raw);
if (!["localhost", "127.0.0.1"].includes(url.hostname)) {
  throw new Error(`Refusing to run tests against ${url.hostname}`);
}
if (!url.pathname.endsWith("_test")) url.pathname += "_test";

process.env.DATABASE_URL = url.toString();
