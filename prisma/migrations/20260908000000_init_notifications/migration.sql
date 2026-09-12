CREATE SCHEMA IF NOT EXISTS "notifications";

CREATE TYPE "notifications"."delivery_status" AS ENUM (
  'pending',
  'processing',
  'delivered',
  'retrying',
  'dead',
  'cancelled'
);

CREATE TABLE "notifications"."notification_deliveries" (
  "id" UUID NOT NULL,
  "idempotency_key" UUID NOT NULL,
  "request_hash" CHAR(64) NOT NULL,
  "requested_by" VARCHAR(64) NOT NULL,
  "channel" VARCHAR(16) NOT NULL,
  "recipient_encrypted" BYTEA NOT NULL,
  "template_code" VARCHAR(120) NOT NULL,
  "template_version" VARCHAR(80),
  "locale" VARCHAR(16) NOT NULL,
  "variables_encrypted" BYTEA NOT NULL,
  "rendered_encrypted" BYTEA,
  "status" "notifications"."delivery_status" NOT NULL DEFAULT 'pending',
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "locked_at" TIMESTAMPTZ(6),
  "locked_by" VARCHAR(128),
  "delivered_at" TIMESTAMPTZ(6),
  "last_error_code" VARCHAR(64),
  "last_error_at" TIMESTAMPTZ(6),
  "correlation_id" VARCHAR(128) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "notifications"."delivery_attempts" (
  "id" BIGSERIAL NOT NULL,
  "delivery_id" UUID NOT NULL,
  "attempt_number" INTEGER NOT NULL,
  "result_class" VARCHAR(64) NOT NULL,
  "smtp_response_code" INTEGER,
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finished_at" TIMESTAMPTZ(6),
  CONSTRAINT "delivery_attempts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "notifications"."worker_heartbeats" (
  "worker_id" VARCHAR(128) NOT NULL,
  "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "worker_heartbeats_pkey" PRIMARY KEY ("worker_id")
);

CREATE UNIQUE INDEX "notification_deliveries_requested_by_idempotency_key_key"
  ON "notifications"."notification_deliveries"("requested_by", "idempotency_key");
CREATE INDEX "notification_deliveries_claim_idx"
  ON "notifications"."notification_deliveries"("status", "next_attempt_at", "created_at");
CREATE INDEX "notification_deliveries_expires_at_idx"
  ON "notifications"."notification_deliveries"("expires_at");
CREATE UNIQUE INDEX "delivery_attempts_delivery_id_attempt_number_key"
  ON "notifications"."delivery_attempts"("delivery_id", "attempt_number");
CREATE INDEX "delivery_attempts_started_at_idx" ON "notifications"."delivery_attempts"("started_at");
CREATE INDEX "worker_heartbeats_last_seen_at_idx" ON "notifications"."worker_heartbeats"("last_seen_at");

ALTER TABLE "notifications"."delivery_attempts"
  ADD CONSTRAINT "delivery_attempts_delivery_id_fkey"
  FOREIGN KEY ("delivery_id") REFERENCES "notifications"."notification_deliveries"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
