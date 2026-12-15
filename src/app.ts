import { randomUUID } from 'node:crypto';
import express, { type Express, type RequestHandler } from 'express';
import pinoHttp from 'pino-http';
import { serviceAuth, requireAnyScope } from './auth-middleware';
import { settings } from './config';
import { DeliveryService } from './delivery-service';
import { errors, errorHandler, notFoundHandler } from './errors';
import type { ServiceJwtVerifier } from './jwks';
import { logger } from './logger';
import type { NotificationMetrics } from './metrics';
import type { DeliveryRepository } from './repository';
import type { OutboundServiceToken } from './service-token';
import { validateDeliveryId, validateDeliveryRequest, validateIdempotencyKey } from './validation';

const asyncHandler =
  (handler: RequestHandler): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };

export function createApp(dependencies: {
  deliveries: DeliveryService;
  repository: DeliveryRepository;
  verifier: ServiceJwtVerifier;
  tokens: OutboundServiceToken;
  metrics: NotificationMetrics;
}): Express {
  const app = express();
  if (settings.api.trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const supplied = req.get('x-correlation-id');
    req.correlationId = supplied && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied) ? supplied : randomUUID();
    res.set('X-Correlation-Id', req.correlationId);
    next();
  });
  app.use(
    pinoHttp({
      logger,
      autoLogging: {
        ignore: (req) => req.url?.split('?')[0] === '/health',
      },
      redact: {
        paths: ['req.headers.authorization', 'req.body.recipient', 'req.body.variables', 'res.headers.set-cookie'],
        censor: '[REDACTED]',
      },
      customProps: (req) => ({ service: settings.api.serviceName, correlationId: req.correlationId }),
    }),
  );
  app.use(express.json({ limit: settings.api.jsonLimit }));
  app.use((req, _res, next) => {
    if (
      ['POST', 'PUT', 'PATCH'].includes(req.method) &&
      Number(req.get('content-length') ?? 0) > 0 &&
      !req.is('application/json')
    ) {
      next(errors.unsupported('MEDIA_TYPE_UNSUPPORTED', 'Content-Type должен быть application/json'));
      return;
    }
    next();
  });

  app.get('/health', (_req, res) => res.json({ status: 'ok', service: settings.api.serviceName }));
  app.get(
    '/ready',
    asyncHandler(async (_req, res) => {
      const [dependenciesState, queue] = await Promise.all([
        dependencies.repository.readiness(settings.worker.healthMaxAgeMs),
        dependencies.repository.queueStats().catch(() => ({ size: Number.POSITIVE_INFINITY, oldestAgeSeconds: 0 })),
      ]);
      const queueAccepting = queue.size < settings.delivery.queueMaxSize;
      const ready = Object.values(dependenciesState).every(Boolean) && queueAccepting;
      res.status(ready ? 200 : 503).json({
        status: ready ? 'ready' : 'not_ready',
        dependencies: { ...dependenciesState, queueAccepting },
      });
    }),
  );
  app.get(
    '/metrics',
    asyncHandler(async (req, res) => {
      if (settings.metrics.bearerToken && req.get('authorization') !== `Bearer ${settings.metrics.bearerToken}`) {
        throw errors.unauthorized('METRICS_AUTH_REQUIRED', 'Требуется авторизация метрик');
      }
      const queue = await dependencies.repository.queueStats();
      dependencies.metrics.queueCapacity.set(settings.delivery.queueMaxSize);
      dependencies.metrics.queueSize.set(queue.size);
      dependencies.metrics.oldestPending.set(queue.oldestAgeSeconds);
      res.type(dependencies.metrics.registry.contentType).send(await dependencies.metrics.registry.metrics());
    }),
  );
  app.get('/.well-known/service-jwks.json', (_req, res) => {
    const jwks = dependencies.tokens.jwks();
    if (!jwks) {
      res.status(404).json({ error: { code: 'JWKS_NOT_CONFIGURED', message: 'JWKS не настроен' } });
      return;
    }
    res.set('Cache-Control', 'public, max-age=60').json(jwks);
  });

  const authenticate = serviceAuth(dependencies.verifier, dependencies.metrics);
  app.post(
    '/internal/v1/deliveries',
    authenticate,
    requireAnyScope('notifications:deliver'),
    asyncHandler(async (req, res) => {
      const request = validateDeliveryRequest(req.body, settings.delivery.maxVariablesBytes);
      const key = validateIdempotencyKey(req.get('idempotency-key'));
      const result = await dependencies.deliveries.create(request, key, req.service!.subject, req.correlationId);
      res.status(202).json({ deliveryId: result.deliveryId, status: result.status });
    }),
  );
  app.get(
    '/internal/v1/deliveries/:deliveryId',
    authenticate,
    requireAnyScope('notifications:deliver', 'notifications:admin'),
    asyncHandler(async (req, res) => {
      const id = validateDeliveryId(String(req.params.deliveryId));
      const isAdmin =
        settings.auth.adminSubjects.includes(req.service!.subject) && req.service!.scopes.has('notifications:admin');
      const delivery = await dependencies.deliveries.status(id, req.service!.subject, isAdmin);
      res.json({
        deliveryId: delivery.deliveryId,
        status: delivery.status,
        attemptCount: delivery.attemptCount,
        nextAttemptAt: delivery.nextAttemptAt?.toISOString() ?? null,
        lastErrorCode: delivery.lastErrorCode,
        deliveredAt: delivery.deliveredAt?.toISOString() ?? null,
        createdAt: delivery.createdAt.toISOString(),
      });
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
