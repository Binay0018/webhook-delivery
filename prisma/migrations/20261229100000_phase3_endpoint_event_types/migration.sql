-- Event-type subscriptions per endpoint. Empty array = all event types.
ALTER TABLE "Endpoint" ADD COLUMN     "eventTypes" TEXT[] DEFAULT ARRAY[]::TEXT[];
