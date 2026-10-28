CREATE SCHEMA IF NOT EXISTS "public";

CREATE TYPE "approach" AS ENUM ('naive', 'update', 'for_update', 'optimistic', 'redis', 'queue');

CREATE TYPE "drop_status" AS ENUM ('scheduled', 'open', 'selling', 'sold_out', 'ended', 'settled');

CREATE TYPE "reservation_status" AS ENUM ('held', 'confirmed', 'expired', 'cancelled');

CREATE TYPE "payment_status" AS ENUM ('pending', 'succeeded', 'failed', 'refunded');

CREATE TABLE "drops" (
    "id" BIGSERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "stock" INTEGER NOT NULL,
    "approach" "approach" NOT NULL,
    "room" BOOLEAN NOT NULL,
    "opens_at" TIMESTAMPTZ NOT NULL,
    "starts_at" TIMESTAMPTZ NOT NULL,
    "ends_at" TIMESTAMPTZ NOT NULL,
    "hold_seconds" INTEGER NOT NULL,
    "admission_rate" INTEGER,
    "status" "drop_status" NOT NULL DEFAULT 'scheduled',
    "ended_at" TIMESTAMPTZ,
    "settled_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drops_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "drop_stock" (
    "drop_id" BIGINT NOT NULL,
    "available" INTEGER NOT NULL,
    "version" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "drop_stock_pkey" PRIMARY KEY ("drop_id")
);

CREATE TABLE "drop_slots" (
    "drop_id" BIGINT NOT NULL,
    "slot" INTEGER NOT NULL,

    CONSTRAINT "drop_slots_pkey" PRIMARY KEY ("drop_id","slot")
);

CREATE TABLE "accounts" (
    "id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "reservations" (
    "id" UUID NOT NULL,
    "drop_id" BIGINT NOT NULL,
    "account_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "reservation_status" NOT NULL,
    "slot" INTEGER,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMPTZ,
    "released_at" TIMESTAMPTZ,

    CONSTRAINT "reservations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "reservation_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "payment_status" NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMPTZ,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "reservations_held_by_expiry" ON "reservations"("drop_id", "expires_at") WHERE (status = 'held'::reservation_status);

CREATE INDEX "reservations_released" ON "reservations"("drop_id", "released_at") WHERE (status = ANY (ARRAY['expired'::reservation_status, 'cancelled'::reservation_status]));

CREATE UNIQUE INDEX "reservations_one_per_account" ON "reservations"("drop_id", "account_id");

CREATE UNIQUE INDEX "reservations_one_holder_per_slot" ON "reservations"("drop_id", "slot") WHERE (status = ANY (ARRAY['held'::reservation_status, 'confirmed'::reservation_status]));

CREATE UNIQUE INDEX "payments_one_per_key" ON "payments"("reservation_id", "idempotency_key");

CREATE UNIQUE INDEX "payments_one_live_per_reservation" ON "payments"("reservation_id") WHERE (status = ANY (ARRAY['pending'::payment_status, 'succeeded'::payment_status]));

ALTER TABLE "drop_stock" ADD CONSTRAINT "drop_stock_drop_id_fkey" FOREIGN KEY ("drop_id") REFERENCES "drops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "drop_slots" ADD CONSTRAINT "drop_slots_drop_id_fkey" FOREIGN KEY ("drop_id") REFERENCES "drops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "sessions" ADD CONSTRAINT "sessions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "reservations" ADD CONSTRAINT "reservations_drop_id_fkey" FOREIGN KEY ("drop_id") REFERENCES "drops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "reservations" ADD CONSTRAINT "reservations_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "reservations" ADD CONSTRAINT "reservations_drop_id_slot_fkey" FOREIGN KEY ("drop_id", "slot") REFERENCES "drop_slots"("drop_id", "slot") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payments" ADD CONSTRAINT "payments_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "drops" ADD CONSTRAINT "drops_stock_positive" CHECK ("stock" > 0);

ALTER TABLE "drops" ADD CONSTRAINT "drops_timeline" CHECK ("opens_at" <= "starts_at" AND "starts_at" < "ends_at");

ALTER TABLE "drops" ADD CONSTRAINT "drops_hold_positive" CHECK ("hold_seconds" > 0);

ALTER TABLE "drops" ADD CONSTRAINT "drops_admission_rate_with_room" CHECK (("room" AND "admission_rate" IS NOT NULL AND "admission_rate" > 0) OR (NOT "room" AND "admission_rate" IS NULL));

ALTER TABLE "drop_stock" ADD CONSTRAINT "drop_stock_available_not_negative" CHECK ("available" >= 0);

ALTER TABLE "reservations" ADD CONSTRAINT "reservations_released_when_ended" CHECK (("status" IN ('expired', 'cancelled')) = ("released_at" IS NOT NULL));

ALTER TABLE "reservations" ADD CONSTRAINT "reservations_confirmed_before_expiry" CHECK (("status" = 'confirmed') = ("confirmed_at" IS NOT NULL) AND ("confirmed_at" IS NULL OR "confirmed_at" < "expires_at"));
