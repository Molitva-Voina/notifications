import type { ErrorRequestHandler, RequestHandler } from 'express';

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const errors = {
  badRequest: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(400, code, message, details),
  unauthorized: (code = 'SERVICE_AUTH_REQUIRED', message = 'Требуется service Bearer token') =>
    new AppError(401, code, message),
  forbidden: (code: string, message: string) => new AppError(403, code, message),
  notFound: (code: string, message: string) => new AppError(404, code, message),
  conflict: (code: string, message: string) => new AppError(409, code, message),
  unsupported: (code: string, message: string) => new AppError(415, code, message),
  tooLarge: (code: string, message: string) => new AppError(413, code, message),
  unavailable: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(503, code, message, details),
};

export const notFoundHandler: RequestHandler = (_req, _res, next) =>
  next(errors.notFound('ROUTE_NOT_FOUND', 'Маршрут не найден'));

export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const appError = error instanceof AppError ? error : new AppError(500, 'INTERNAL_ERROR', 'Внутренняя ошибка');
  if (!(error instanceof AppError)) {
    req.log?.error(
      { errorCode: 'INTERNAL_ERROR', errorType: String(error?.name ?? 'Error').slice(0, 64) },
      'request_failed',
    );
  }
  res.status(appError.statusCode).json({
    error: {
      code: appError.code,
      message: appError.message,
      ...(appError.details ? { details: appError.details } : {}),
    },
    meta: { correlationId: req.correlationId },
  });
};
