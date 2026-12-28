-- Outbox dispatch marker for the worker's Postgres -> BullMQ dispatcher.
-- Vercel only writes PostgreSQL; Redis is exclusively a worker dependency.
ALTER TABLE "Delivery" ADD COLUMN "enqueuedAt" TIMESTAMP(3);

-- The dispatcher polls due PENDING rows with enqueuedAt IS NULL. A partial
-- index keeps that one-second poll cheap even as historical deliveries grow.
CREATE INDEX "Delivery_outbox_due_idx"
  ON "Delivery"("nextAttemptAt", "id")
  WHERE "enqueuedAt" IS NULL AND "status" = 'PENDING';
