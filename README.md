# Notifications

`notifications` reliably accepts internal notification commands, stores them in PostgreSQL and delivers email asynchronously through SMTP. The API returns `202 Accepted` after the durable database write; SMTP and Content outages do not lose the accepted command.

## Contract

- `POST /internal/v1/deliveries` requires an RS256 service JWT with audience `notifications-internal`, scope `notifications:deliver`, and a UUID `Idempotency-Key`.
- Repeating the same key and normalized payload returns the existing delivery. Reusing the key with a different payload returns `409 IDEMPOTENCY_KEY_REUSED`.
- `GET /internal/v1/deliveries/:deliveryId` is available to the creating service. An allow-listed administrative subject also needs `notifications:admin`.
- `GET /health` is liveness. `GET /ready` checks PostgreSQL, the migrated schema, a recent worker heartbeat and queue capacity. SMTP is intentionally not a readiness dependency.
- API `GET /metrics` exposes acceptance/queue metrics. Worker `GET :3006/metrics` exposes render, SMTP, retry/dead and recovery metrics. Set `METRICS_BEARER_TOKEN` to protect both scrape targets.

The request body is defined in [openapi.yaml](openapi.yaml). Callers choose the recipient and create secret links; Notifications never looks up user accounts. Sender, headers, subject, HTML and text cannot be supplied by callers.

## Local start

Requirements are pinned to Node.js `22.14.0`, pnpm `10.15.1`, PostgreSQL `17.5`, Prisma `6.19.3`, Express `5.2.1` and Nodemailer `10.0.0`.

```bash
docker network create molitva-backend
docker compose --profile dev up --build
```

Mailpit SMTP listens on `127.0.0.1:1025`; its UI is at `http://127.0.0.1:8025`. Mailpit is behind the `dev` profile and is not part of a production start.

For direct development:

```bash
cp .env.example .env
pnpm install
pnpm db:migrate:deploy
pnpm dev
pnpm dev:worker
```

Generate a data-encryption key with `openssl rand -base64 32`. The example key and static `CONTENT_SERVICE_TOKEN` are development-only. Production validation requires non-empty SMTP credentials, encrypted SMTP transport, a 32-byte data key, outbound RS256 credentials, safe JWKS URLs, and a non-local Content URL.

## Content rendering

Templates remain owned by Content. The worker calls:

```text
POST /internal/v1/notification-templates/:code/render
```

using a short-lived RS256 token with scope `content:notification-template:render` and sends the locale in the request body. Content validates the variables. The trusted subject, HTML and text are encrypted and cached on the delivery; a deterministic SHA-256 version is recorded when Content does not return an explicit version. SMTP retries therefore reuse the exact rendered result even if the active Content template changes.

Configure `NOTIFICATIONS_SERVICE_PRIVATE_KEY`, `NOTIFICATIONS_SERVICE_KEY_ID`, and `CONTENT_SERVICE_AUDIENCE`. The same key is published at `/.well-known/service-jwks.json` so Content can configure `NOTIFICATIONS_SERVICE_JWKS_URL`.

## Retry and delivery semantics

Workers claim jobs with `FOR UPDATE SKIP LOCKED`. A claim increments `attemptCount` and creates a safe `DeliveryAttempt`; neither MIME nor credentials are stored. Retry delay uses exponential jitter between 50% and 100% of the capped delay:

```text
min(RETRY_MAX_MS, RETRY_BASE_MS * 2^(attempt-1)) * [0.5, 1.0)
```

SMTP 4xx responses, known connection setup failures, Content 5xx responses and Content timeouts retry. SMTP 5xx responses, rejected or missing templates, invalid rendered output and configuration errors become `dead`. Retryable failures become `dead` after `DELIVERY_MAX_ATTEMPTS`.

The worker commits `smtp_sending` on the current attempt before calling SMTP. A stale claim before this point can retry. Once SMTP accepts the message, the worker retries only the database confirmation. An uncertain final response or a restart with an unfinished `smtp_sending` attempt moves the delivery to `dead` with `SMTP_OUTCOME_UNKNOWN`. This also covers a crash just before the network call. The service prioritizes avoiding duplicate messages in that window. A message can remain unsent.

Use the delivery ID, attempt number, correlation ID and stable Message-ID (`<delivery-id@sender-domain>`) to check the provider logs before retention expires. If the provider confirms acceptance, do not resend. If it confirms non-acceptance, request a fresh delivery from the originating service when still appropriate. Leave unresolved outcomes on hold. SMTP does not guarantee exactly-once delivery.

During rollout, drain and stop the previous workers before starting this version. Old workers automatically retry every stale claim and cannot recognize the new marker. Check any outstanding older `processing` attempts against provider logs before the switch.

## Security and operations

- Recipient, variables and rendered email are encrypted with AES-256-GCM.
- Pino redacts authorization, recipients, variables, tokens and rendered content.
- Prometheus labels contain only bounded service/status/error classes.
- No SMTP password, bearer token, full email address, private link or MIME is persisted or logged.
- Retention expires queued work and removes terminal records after `DELIVERY_RETENTION_DAYS`.
- Production must configure SPF, DKIM, DMARC and provider-required PTR/rDNS outside the application.

Dead-delivery investigation and approved replay are documented in [ops/dead-deliveries-runbook.md](ops/dead-deliveries-runbook.md). There is no public replay endpoint.

## Verification

```bash
pnpm format:check
pnpm lint
pnpm prisma:validate
pnpm test
pnpm verify
```

CI applies the Prisma migration to a clean PostgreSQL 17 database before running verification. On an existing managed database, use `pnpm db:migrate:status` first and then `pnpm db:migrate:deploy`; the migration creates only the dedicated `notifications` schema.

## Caller migration status

The neighboring contracts were inspected before implementation. Prayer already targets `/internal/v1/deliveries` but its legacy payload/header handling still needs a separate migration. Identity still targets `/internal/v1/jobs`, and Content still publishes to `/events`. Per the technical assignment, caller changes happen only after this service is accepted under their own migration tasks; this repository does not modify sibling services.
