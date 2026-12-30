-- Per-app Paystack mode: each app (and each record it creates) is LIVE or TEST.
CREATE TYPE "PaystackMode" AS ENUM ('LIVE', 'TEST');

ALTER TABLE "App" ADD COLUMN "paystackMode" "PaystackMode" NOT NULL DEFAULT 'LIVE';
ALTER TABLE "Payment" ADD COLUMN "paystackMode" "PaystackMode" NOT NULL DEFAULT 'LIVE';
ALTER TABLE "Card" ADD COLUMN "paystackMode" "PaystackMode" NOT NULL DEFAULT 'LIVE';
ALTER TABLE "Transfer" ADD COLUMN "paystackMode" "PaystackMode" NOT NULL DEFAULT 'LIVE';
ALTER TABLE "WebhookEvent" ADD COLUMN "paystackMode" "PaystackMode" NOT NULL DEFAULT 'LIVE';
