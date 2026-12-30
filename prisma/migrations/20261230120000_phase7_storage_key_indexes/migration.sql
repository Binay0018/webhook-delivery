-- Lookup/uniqueness support for S3-backed payload keys and DLQ archive keys.
-- PostgreSQL unique indexes permit multiple NULLs, so inline events and
-- unarchived dead letters remain unrestricted.
CREATE UNIQUE INDEX "Event_payloadS3Key_key" ON "Event"("payloadS3Key");
CREATE UNIQUE INDEX "DeadLetter_archiveS3Key_key" ON "DeadLetter"("archiveS3Key");
