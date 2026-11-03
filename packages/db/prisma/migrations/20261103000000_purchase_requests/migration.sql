CREATE TYPE "purchase_request_status" AS ENUM ('pending', 'reserved', 'sold_out');

CREATE TABLE "purchase_requests" (
    "id" BIGSERIAL NOT NULL,
    "drop_id" BIGINT NOT NULL,
    "account_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "purchase_request_status" NOT NULL,
    "reservation_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMPTZ,

    CONSTRAINT "purchase_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "purchase_requests_pending" ON "purchase_requests"("drop_id", "id") WHERE (status = 'pending'::purchase_request_status);

CREATE UNIQUE INDEX "purchase_requests_one_per_account" ON "purchase_requests"("drop_id", "account_id");

ALTER TABLE "purchase_requests" ADD CONSTRAINT "purchase_requests_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "purchase_requests" ADD CONSTRAINT "purchase_requests_reserved_with_reservation" CHECK (("status" = 'reserved') = ("reservation_id" IS NOT NULL));

ALTER TABLE "purchase_requests" ADD CONSTRAINT "purchase_requests_decided_unless_pending" CHECK (("status" = 'pending') = ("decided_at" IS NULL));
