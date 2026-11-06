ALTER TABLE "reservations" ADD CONSTRAINT "reservations_expired_at_or_after_expiry" CHECK ("status" <> 'expired' OR "released_at" >= "expires_at");

ALTER TABLE "reservations" ADD CONSTRAINT "reservations_cancelled_before_expiry" CHECK ("status" <> 'cancelled' OR "released_at" < "expires_at");
