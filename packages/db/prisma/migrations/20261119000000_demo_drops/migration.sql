ALTER TABLE "drops" ADD COLUMN "demo" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "drops_one_live_demo" ON "drops"("demo") WHERE (demo AND (status <> 'settled'::drop_status));
