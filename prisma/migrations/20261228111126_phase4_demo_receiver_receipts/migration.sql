-- CreateTable
CREATE TABLE "DemoReceiverReceipt" (
    "id" TEXT NOT NULL,
    "demoReceiverId" TEXT NOT NULL,
    "webhookId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DemoReceiverReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DemoReceiverReceipt_demoReceiverId_createdAt_idx" ON "DemoReceiverReceipt"("demoReceiverId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "DemoReceiverReceipt_demoReceiverId_webhookId_key" ON "DemoReceiverReceipt"("demoReceiverId", "webhookId");

-- AddForeignKey
ALTER TABLE "DemoReceiverReceipt" ADD CONSTRAINT "DemoReceiverReceipt_demoReceiverId_fkey" FOREIGN KEY ("demoReceiverId") REFERENCES "DemoReceiver"("id") ON DELETE CASCADE ON UPDATE CASCADE;
