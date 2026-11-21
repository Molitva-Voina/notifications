import pino from 'pino';
import pinoHttp from 'pino-http';
import { settings } from './config';

export const logger = pino({
  level: settings.api.logLevel,
  base: { service: settings.api.serviceName },
  redact: {
    paths: [
      'password',
      '*.password',
      'token',
      '*.token',
      'authorization',
      'req.headers.authorization',
      'req.body.recipient',
      'req.body.variables',
      'recipient',
      '*.recipient',
      'email',
      '*.email',
      'html',
      'text',
      'subject',
      'rendered',
      '*.rendered',
    ],
    censor: '[REDACTED]',
  },
});

export const requestLogger = pinoHttp({
  logger,
  autoLogging: {
    ignore: (req) => req.url?.split('?')[0] === '/health',
  },
  customProps: (req) => ({ correlationId: req.headers['x-correlation-id'] }),
  serializers: {
    req: (req) => ({ method: req.method, url: req.url, correlationId: req.headers['x-correlation-id'] }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
});
