import { setTimeout as sleep } from 'node:timers/promises';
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
  private readonly shutdown = new AbortController();
  private lastProgress = Date.now();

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
    let phase: 'decrypt' | 'render' | 'persist' | 'smtp' = 'decrypt';
    let responseCode: number | undefined;
    let smtpStartedAt = 0;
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
        phase = 'persist';
        await repository.saveRendered(delivery, vault.encryptJson(rendered), result.version);
      }
      phase = 'persist';
      await repository.beginSmtp(delivery);
      phase = 'smtp';
      smtpStartedAt = Date.now();
      responseCode = await smtp.send(recipient.email, rendered, delivery.correlationId, delivery.id);
    } catch (error) {
      const failure =
        phase === 'smtp' && !(error instanceof DeliveryFailure)
          ? new DeliveryFailure('SMTP_OUTCOME_UNKNOWN', false)
          : this.normalizeFailure(error);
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
      return;
    }

    // SMTP has accepted the message. No error below may schedule another send.
    metrics.smtpLatency.observe((Date.now() - smtpStartedAt) / 1_000);
    metrics.smtpAvailable.set(1);
    const deadline = smtpStartedAt + config.lockTimeoutMs;
    for (let retry = 0; ; retry++) {
      try {
        await repository.delivered(delivery, responseCode);
        break;
      } catch (error) {
        const lost = error instanceof Error && error.message === 'DELIVERY_LOCK_LOST';
        const pause = Math.min(1000, 50 * 2 ** retry);
        if (lost || retry >= 5 || this.stopping || Date.now() + pause >= deadline) {
          // Leave the durable smtp_sending marker for maintenance to quarantine.
          metrics.outcomes.inc({ status: 'accepted_unconfirmed' });
          log.error(
            { attemptCount: delivery.attemptCount, smtpResponseCode: responseCode },
            'delivery_accepted_not_persisted',
          );
          return;
        }
        await wait(pause);
      }
    }
    metrics.outcomes.inc({ status: 'delivered' });
    metrics.endToEnd.observe((Date.now() - delivery.createdAt.valueOf()) / 1_000);
    log.info({ attemptCount: delivery.attemptCount }, 'delivery_delivered');
  }

  async tick(): Promise<boolean> {
    const delivery = await this.dependencies.repository.claim(this.workerId);
    if (!delivery) return false;
    this.dependencies.metrics.active.inc();
    try {
      await this.process(delivery);
    } finally {
      this.dependencies.metrics.active.dec();
    }
    return true;
  }

  private async maintenance(): Promise<void> {
    const recovered = await this.dependencies.repository.recoverStale(this.dependencies.config.lockTimeoutMs);
    if (recovered) {
      this.dependencies.metrics.recovered.inc(recovered);
      this.dependencies.logger.warn({ recovered }, 'stale_deliveries_recovered');
    }
    const cancelled = await this.dependencies.repository.cancelExpired();
    const deleted = await this.dependencies.repository.deleteExpired();
    if (cancelled || deleted) this.dependencies.logger.info({ cancelled, deleted }, 'delivery_retention_applied');
  }

  private async loop(job: string, interval: number, run: () => Promise<boolean | void>): Promise<void> {
    while (!this.stopping) {
      try {
        if (await run()) continue;
      } catch (error) {
        this.dependencies.logger.error(
          { job, errorCode: 'WORKER_LOOP_FAILED', errorType: String((error as Error)?.name ?? 'Error').slice(0, 64) },
          'notifications_worker_loop_failed',
        );
      }
      await sleep(interval, undefined, { signal: this.shutdown.signal }).catch((error) => {
        if (!this.stopping) throw error;
      });
    }
  }

  start(): void {
    if (this.running || this.stopping) return;
    const { repository, config, metrics } = this.dependencies;
    this.lastProgress = Date.now();
    const poll = async () => {
      const busy = await this.tick();
      this.lastProgress = Date.now();
      metrics.progress.set(this.lastProgress / 1000);
      return busy;
    };
    this.running = Promise.all([
      this.loop('heartbeat', config.heartbeatMs, async () => {
        // A live timer must not hide a stalled claim loop indefinitely.
        if (Date.now() - this.lastProgress <= Math.max(config.lockTimeoutMs, config.pollMs * 3))
          await repository.heartbeat(this.workerId);
      }),
      this.loop('maintenance', config.maintenanceMs, () => this.maintenance()),
      ...Array.from({ length: config.concurrency }, () => this.loop('delivery', config.pollMs, poll)),
    ]).then(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.shutdown.abort();
    await this.running;
    this.dependencies.smtp.close();
  }
}
