# Отчёт о выполнении ТЗ: сервис Notifications

Дата выполнения: 2026-09-08  
Исходное ТЗ: `tz.md`  
Статус: реализовано и проверено локально

## 1. Результат

Создан самостоятельный TypeScript-сервис `notifications`, который:

- принимает внутренние команды `POST /internal/v1/deliveries`;
- проверяет RS256 service JWT через JWKS вызывающего сервиса;
- атомарно обеспечивает идемпотентность по `(requestedBy, Idempotency-Key)`;
- сначала сохраняет задание в PostgreSQL и возвращает `202 Accepted`;
- асинхронно получает доверенный render у Content и отправляет письмо через SMTP;
- поддерживает конкурентный claim через `FOR UPDATE SKIP LOCKED`, retry с exponential jitter, `dead`, recovery зависших `processing` и graceful shutdown;
- хранит recipient, variables и отрендерованное письмо только в зашифрованном AES-256-GCM виде;
- публикует безопасные статусы, readiness и Prometheus-метрики без PII labels;
- содержит Docker Compose для PostgreSQL 17.5 и Mailpit, production Docker targets, OpenAPI, CI и runbook для dead-доставок.

## 2. Фактические контракты соседних сервисов

До реализации проверены текущие исходники Identity, Content, Prayer и Community:

- Content монтирует renderer по `POST /api/v1/internal/email-templates/:code/render` и возвращает результат в envelope `data` с `subject`, `bodyHtml`, `bodyText`.
- Prayer уже обращается к `/internal/v1/deliveries`, но передаёт legacy payload и пока не устанавливает обязательный `Idempotency-Key`/канонический service JWT.
- Identity для mail-событий пока вызывает legacy `/internal/v1/jobs`.
- Content legacy notification-client пока отправляет в `/events`.
- Community адресные уведомления пока не реализует.

Соседние репозитории не изменялись: раздел 16 ТЗ требует переключать их только после приёмки Notifications и по отдельным ТЗ миграции.

## 3. Реализованные компоненты

### API и авторизация

- `POST /internal/v1/deliveries` — `202` для нового и идентичного повторного запроса, `409 IDEMPOTENCY_KEY_REUSED` при другом payload.
- `GET /internal/v1/deliveries/:deliveryId` — доступ только создавшему сервису или allow-listed admin subject со scope `notifications:admin`.
- `GET /health`, `GET /ready`, API `GET /metrics` и worker `GET :3006/metrics`.
- `GET /.well-known/service-jwks.json` отдаёт ключ только при настроенной исходящей RS256-подписи.
- Проверяются `alg=RS256`, `kid`, подпись, `iss`, `sub`, `aud`, `iat`, `exp`, опциональный `nbf`, максимальный TTL и scope `notifications:deliver`.
- JWKS кэшируется с ограниченным TTL; неизвестный/сменившийся `kid` и неверная подпись вызывают принудительное обновление JWKS один раз.
- Production-валидация запрещает localhost/test JWKS и Content URL, тестовый encryption key, незашифрованный SMTP, пустые SMTP credentials и отсутствие исходящего RSA-ключа.

### Данные и надёжность

- Prisma-модели `NotificationDelivery`, `DeliveryAttempt`, `WorkerHeartbeat` в отдельной схеме `notifications`.
- Уникальный индекс `(requested_by, idempotency_key)` и индекс конкурентного claim.
- Статусы: `pending`, `processing`, `delivered`, `retrying`, `dead`, `cancelled`.
- Каждая попытка хранит только безопасный класс результата, SMTP response code и timestamps.
- Получатель, variables и доверенный render шифруются AES-256-GCM; MIME, пароль SMTP и bearer-токены не сохраняются.
- Зависший lease атомарно возвращается в `retrying`; незавершённая attempt получает `STALE_PROCESSING_RECOVERED`.
- При потере worker lease обновление delivery и attempt откатывается одной транзакцией.
- Retention отменяет просроченную очередь и удаляет терминальные записи после configured retention.

### Content и SMTP

- Worker вызывает фактический Content renderer с короткоживущим service JWT, `X-Correlation-Id` и `Accept-Language`.
- Content 5xx/timeout приводит к retry; 4xx template validation — к `dead`.
- Если Content не возвращает явную версию шаблона, фиксируется SHA-256 доверенного render.
- Render шифруется и повторно используется при SMTP retry, поэтому активный шаблон не меняется между попытками одной доставки.
- Nodemailer настроен с запретом file/URL access и `rejectUnauthorized=true`; вызывающий сервис не может задавать sender, headers, subject, HTML или text.
- SMTP 4xx/transport errors повторяются, SMTP 5xx и ошибки конфигурации становятся permanent.
- SMTP не участвует в `/ready`: API остаётся способным надёжно принять задание во время SMTP outage.

### Наблюдаемость

- Счётчики принятых, delivered/retrying/dead, render и SMTP ошибок, recovery зависших задач.
- Гистограммы end-to-end и SMTP latency.
- Gauge размера очереди, возраста старейшей pending и последней доступности SMTP.
- API и worker имеют отдельные scrape endpoints, поэтому метрики не теряются из-за раздельных процессов Compose.
- Pino redaction для authorization, recipient/email, variables, token, subject, HTML и text.
- В labels используются только ограниченные `requested_by`, `status`, `error_class`/`reason`; email, token и содержимое письма отсутствуют.

## 4. Проверки

Выполнено успешно:

- `pnpm format:check` — все файлы соответствуют Prettier;
- `pnpm lint` — строгий TypeScript `--noEmit`, ошибок нет;
- `pnpm prisma:validate` — схема валидна;
- unit: 6/6;
- integration на PostgreSQL 17.5: 1/1;
- e2e HTTP → Content mock → worker → Mailpit SMTP → `delivered`: 1/1;
- полный `pnpm verify` — exit code 0;
- Prisma migration на чистой БД — применена;
- повторный `prisma migrate deploy` на существующей БД — `No pending migrations to apply`;
- `docker compose config --quiet` — успешно;
- собраны оба target на целевых Node.js `22.14.0` и pnpm `10.15.1`: `migrate` и минимальный `runtime`;
- migration target фактически запущен внутри Docker — успешно;
- API/worker фактически запущены из production runtime image;
- `/health` вернул `ok`;
- `/ready` вернул `database=true`, `schema=true`, `worker=true`, `queueAccepting=true`.
- worker `:3006/health` вернул `ok`, а `:3006/metrics` содержит SMTP/render/retry metric families.

Локальный host имел Node.js 24/pnpm 11 и показывал ожидаемое предупреждение engine; окончательная Docker-сборка и запуск выполнены на зафиксированном ТЗ runtime Node.js 22.14.0/pnpm 10.15.1.

После проверки контейнеры API, worker, PostgreSQL и Mailpit остановлены. Тестовый Docker volume сохранён для быстрого повторного запуска; пользовательские данные не удалялись.

## 5. Основные артефакты

- `src/app.ts` — HTTP API, health/readiness/metrics и безопасные ответы.
- `src/jwks.ts`, `src/auth-middleware.ts`, `src/service-token.ts` — входящий и исходящий service JWT.
- `src/delivery-service.ts`, `src/repository.ts` — идемпотентность, статусы и PostgreSQL queue.
- `src/worker.ts` — claim, render, SMTP, retry/dead, recovery и graceful stop.
- `src/vault.ts` — AES-256-GCM.
- `prisma/schema.prisma` и `prisma/migrations/20260908000000_init_notifications/migration.sql`.
- `openapi.yaml` — канонический внутренний контракт.
- `docker-compose.yml`, `Dockerfile`, `.env.example`.
- `tests/core.test.ts`, `tests/integration.test.ts`, `tests/e2e.test.ts`.
- `ops/dead-deliveries-runbook.md`.
- `.github/workflows/ci.yml`.

## 6. Что требуется вне этого репозитория

Перед production rollout необходимо:

1. Выдать Notifications уникальный RSA key/kid и настроить доверие к его JWKS в Content. Текущий Content поддерживает один `INTERNAL_SERVICE_JWKS_URL`; если Content должен одновременно доверять нескольким независимым JWKS, ему потребуется отдельное расширение multi-JWKS или централизованный service-JWKS.
2. Настроить реальные SMTP credentials через secrets и DNS отправителя: SPF, DKIM, DMARC, при необходимости PTR/rDNS.
3. Сформировать 32-байтовый production `NOTIFICATIONS_ENCRYPTION_KEY` и организовать его защищённое хранение/ротацию.
4. После приёмки создать отдельные задачи миграции Identity, Content и Prayer на канонический payload, `Idempotency-Key` и scope `notifications:deliver`.
5. Настроить alert на `notifications_delivery_outcomes_total{status="dead"}` и SMTP/render error metrics.

Ограничение SMTP явно задокументировано в README: между принятием письма SMTP-сервером и commit статуса в PostgreSQL нет общей транзакции, поэтому crash в этом окне теоретически может дать повторную SMTP submission. API-идемпотентность исключает дублирование заданий; при наличии такой функции у провайдера рекомендуется дополнительная provider-side дедупликация.

## 7. Отложенная задача: переход с TypeScript на JavaScript

Принято решение позднее привести Notifications к общему технологическому стеку остальных backend-сервисов и переписать текущую TypeScript-реализацию на JavaScript.

На текущем этапе переписывание не выполняется: существующий код и результаты проверок сохранены без изменений. Перед возвратом к задаче необходимо скорректировать пункт 3 исходного `tz.md`, поскольку сейчас он явно требует TypeScript. При переносе на JavaScript должны быть сохранены API-контракт, схема и миграции БД, поведение worker, требования безопасности, Docker-окружение и текущий набор unit/integration/e2e-проверок.
