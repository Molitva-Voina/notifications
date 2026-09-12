import type { Server } from 'node:http';
import { createDependencies } from './bootstrap';
import { settings, validateConfiguration } from './config';
import { logger } from './logger';
import { prisma } from './prisma';
import { DeliveryWorker } from './worker';
import { startWorkerMetricsServer } from './worker-metrics-server';

let worker: DeliveryWorker | undefined;
let metricsServer: Server | undefined;
let stopping = false;

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'notifications_worker_shutting_down');
  await worker?.stop();
  await new Promise<void>((resolve) => (metricsServer ? metricsServer.close(() => resolve()) : resolve()));
  await prisma.$disconnect();
}

async function main(): Promise<void> {
  validateConfiguration();
  await prisma.$connect();
  const dependencies = createDependencies();
  metricsServer = startWorkerMetricsServer(
    settings.worker.metricsPort,
    dependencies.metrics,
    settings.metrics.bearerToken,
  );
  worker = new DeliveryWorker({
    ...dependencies,
    logger,
    config: {
      ...settings.worker,
      ...settings.delivery,
    },
  });
  const recovered = await dependencies.repository.recoverStale(settings.delivery.lockTimeoutMs);
  if (recovered) dependencies.metrics.recovered.inc(recovered);
  worker.start();
  logger.info(
    { workerId: worker.workerId, concurrency: settings.worker.concurrency, metricsPort: settings.worker.metricsPort },
    'notifications_worker_started',
  );
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch(async (error) => {
  logger.fatal(
    { errorCode: 'WORKER_STARTUP_FAILED', errorType: String(error?.name ?? 'Error') },
    'notifications_worker_failed',
  );
  await prisma.$disconnect().catch(() => undefined);
  process.exitCode = 1;
});
