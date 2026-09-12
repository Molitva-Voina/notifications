import type { Logger } from 'pino';
import type { AuthenticatedService } from './types';

declare global {
  namespace Express {
    interface Request {
      correlationId: string;
      service?: AuthenticatedService;
      log?: Logger;
    }
  }
}

export {};
