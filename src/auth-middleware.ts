import type { RequestHandler } from 'express';
import { AppError, errors } from './errors';
import type { NotificationMetrics } from './metrics';
import type { ServiceJwtVerifier } from './jwks';

export const serviceAuth = (verifier: ServiceJwtVerifier, metrics: NotificationMetrics): RequestHandler =>
  async function authenticate(req, _res, next) {
    try {
      const match = /^Bearer\s+(.+)$/i.exec(req.get('authorization') ?? '');
      if (!match) throw errors.unauthorized();
      req.service = await verifier.verify(match[1]!);
      next();
    } catch (error) {
      const reason = error instanceof AppError ? error.code : 'SERVICE_AUTH_INVALID';
      metrics.authFailures.inc({ reason });
      next(
        error instanceof AppError ? error : errors.unauthorized('SERVICE_AUTH_INVALID', 'Некорректный service token'),
      );
    }
  };

export const requireAnyScope = (...required: string[]): RequestHandler =>
  function authorize(req, _res, next) {
    if (req.service && required.some((scope) => req.service!.scopes.has(scope) || req.service!.scopes.has('*'))) {
      next();
      return;
    }
    next(errors.forbidden('SERVICE_SCOPE_REQUIRED', 'Недостаточно служебных прав'));
  };
