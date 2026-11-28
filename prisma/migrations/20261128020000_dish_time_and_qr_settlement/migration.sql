ALTER TYPE "RoomPaymentMethod" ADD VALUE IF NOT EXISTS 'PROMPTPAY';

ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "orderedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "OrderItem" AS item
SET "orderedAt" = "Order"."createdAt"
FROM "Order"
WHERE "Order".id = item."orderId";
