import type { Server } from 'node:http';
import { createApp } from './app';
import { createDependencies } from './bootstrap';
import { settings, validateConfiguration } from './config';
import { logger } from './logger';
import { prisma } from './prisma';

let server: Server | undefined;
let stopping = false;

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'notifications_api_shutting_down');
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await prisma.$disconnect();
}

async function main(): Promise<void> {
  validateConfiguration();
  await prisma.$connect();
  const dependencies = createDependencies();
  const app = createApp(dependencies);
  server = app.listen(settings.api.port, () => logger.info({ port: settings.api.port }, 'notifications_api_started'));
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch(async (error) => {
  logger.fatal({ errorCode: 'STARTUP_FAILED', errorType: String(error?.name ?? 'Error') }, 'notifications_api_failed');
  await prisma.$disconnect().catch(() => undefined);
  process.exitCode = 1;
});
