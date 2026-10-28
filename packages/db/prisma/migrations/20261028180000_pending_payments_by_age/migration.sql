CREATE INDEX "payments_pending_by_age" ON "payments"("created_at") WHERE (status = 'pending'::payment_status);
