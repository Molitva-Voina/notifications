import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { ContentClient } from './content-client';
import type { NotificationMetrics } from './metrics';
import type { ClaimedDelivery, DeliveryRepository } from './repository';
import type { SmtpSender } from './smtp';
import { DeliveryFailure, type RenderedEmail } from './types';
import type { Vault } from './vault';

const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function retryDelayMs(attempt: number, baseMs: number, maxMs: number, random = Math.random): number {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(exponential / 2 + random() * (exponential / 2));
}

export class DeliveryWorker {
  readonly workerId = `${hostname()}:${process.pid}:${randomUUID()}`;
  private stopping = false;
  private running?: Promise<void>;
  private lastMaintenanceAt = 0;

  constructor(
    private readonly dependencies: {
      repository: DeliveryRepository;
      content: ContentClient;
      smtp: SmtpSender;
      vault: Vault;
      metrics: NotificationMetrics;
      logger: Logger;
      config: {
        pollMs: number;
        concurrency: number;
        heartbeatMs: number;
        maintenanceMs: number;
        lockTimeoutMs: number;
        maxAttempts: number;
        retryBaseMs: number;
        retryMaxMs: number;
      };
    },
  ) {}

  private normalizeFailure(error: unknown): DeliveryFailure {
    if (error instanceof DeliveryFailure) return error;
    if (error instanceof Error && error.message === 'DELIVERY_LOCK_LOST')
      return new DeliveryFailure('DELIVERY_LOCK_LOST', true);
    return new DeliveryFailure('DELIVERY_INTERNAL_ERROR', true);
  }

  private async process(delivery: ClaimedDelivery): Promise<void> {
    const { repository, content, smtp, vault, metrics, logger, config } = this.dependencies;
    const log = logger.child({
      correlationId: delivery.correlationId,
      deliveryId: delivery.id,
      requestedBy: delivery.requestedBy,
    });
    let phase: 'decrypt' | 'render' | 'smtp' = 'decrypt';
    const startedAt = Date.now();
    try {
      const recipient = vault.decryptJson<{ email: string }>(delivery.recipientEncrypted);
      const variables = vault.decryptJson<Record<string, unknown>>(delivery.variablesEncrypted);
      let rendered: RenderedEmail;
      if (delivery.renderedEncrypted) {
        rendered = vault.decryptJson<RenderedEmail>(delivery.renderedEncrypted);
      } else {
        phase = 'render';
        const result = await content.render(delivery.templateCode, delivery.locale, variables, delivery.correlationId);
        rendered = result.rendered;
        await repository.saveRendered(delivery.id, this.workerId, vault.encryptJson(rendered), result.version);
      }
      phase = 'smtp';
      const smtpStartedAt = Date.now();
      await smtp.send(recipient.email, rendered, delivery.correlationId);
      metrics.smtpLatency.observe((Date.now() - smtpStartedAt) / 1_000);
      metrics.smtpAvailable.set(1);
      await repository.delivered(delivery);
      metrics.outcomes.inc({ status: 'delivered' });
      metrics.endToEnd.observe((Date.now() - delivery.createdAt.valueOf()) / 1_000);
      log.info({ attemptCount: delivery.attemptCount }, 'delivery_delivered');
    } catch (error) {
      const failure = this.normalizeFailure(error);
      if (phase === 'render') metrics.renderErrors.inc({ error_class: failure.code });
      if (phase === 'smtp') {
        metrics.smtpErrors.inc({ error_class: failure.code });
        metrics.smtpAvailable.set(0);
      }
      const terminal = !failure.retryable || delivery.attemptCount >= config.maxAttempts;
      const delay = retryDelayMs(delivery.attemptCount, config.retryBaseMs, config.retryMaxMs);
      try {
        await repository.failed(delivery, failure, new Date(Date.now() + delay), terminal);
      } catch (persistError) {
        if (persistError instanceof Error && persistError.message === 'DELIVERY_LOCK_LOST') {
          log.warn(
            { errorCode: 'DELIVERY_LOCK_LOST', attemptCount: delivery.attemptCount },
            'delivery_result_not_persisted',
          );
          return;
        }
        throw persistError;
      }
      metrics.outcomes.inc({ status: terminal ? 'dead' : 'retrying' });
      log[terminal ? 'error' : 'warn'](
        {
          errorCode: failure.code,
          attemptCount: delivery.attemptCount,
          smtpResponseCode: failure.smtpResponseCode,
          durationMs: Date.now() - startedAt,
        },
        terminal ? 'delivery_dead' : 'delivery_retry_scheduled',
      );
    }
  }

  async tick(): Promise<boolean> {
    const delivery = await this.dependencies.repository.claim(this.workerId);
    if (!delivery) return false;
    await this.process(delivery);
    return true;
  }

  private async maintenance(): Promise<void> {
    const now = Date.now();
    if (now - this.lastMaintenanceAt < this.dependencies.config.maintenanceMs) return;
    this.lastMaintenanceAt = now;
    const recovered = await this.dependencies.repository.recoverStale(this.dependencies.config.lockTimeoutMs);
    if (recovered) {
      this.dependencies.metrics.recovered.inc(recovered);
      this.dependencies.logger.warn({ recovered }, 'stale_deliveries_recovered');
    }
    const cancelled = await this.dependencies.repository.cancelExpired();
    const deleted = await this.dependencies.repository.deleteExpired();
    if (cancelled || deleted) this.dependencies.logger.info({ cancelled, deleted }, 'delivery_retention_applied');
  }

  private async loop(): Promise<void> {
    const { repository, config } = this.dependencies;
    let lastHeartbeat = 0;
    while (!this.stopping) {
      try {
        if (Date.now() - lastHeartbeat >= config.heartbeatMs) {
          await repository.heartbeat(this.workerId);
          lastHeartbeat = Date.now();
        }
        await this.maintenance();
        const completed = await Promise.all(Array.from({ length: config.concurrency }, () => this.tick()));
        if (!completed.some(Boolean)) await wait(config.pollMs);
      } catch (error) {
        this.dependencies.logger.error(
          { errorCode: 'WORKER_LOOP_FAILED', errorType: String((error as Error)?.name ?? 'Error').slice(0, 64) },
          'notifications_worker_loop_failed',
        );
        await wait(config.pollMs);
      }
    }
  }

  start(): void {
    if (!this.running) this.running = this.loop();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.running;
    this.dependencies.smtp.close();
  }
}
