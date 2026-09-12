import { DeliveryStatus, Prisma, type NotificationDelivery, type PrismaClient } from '@prisma/client';
import type { DeliveryView } from './types';

export interface NewDeliveryRecord {
  idempotencyKey: string;
  requestHash: string;
  requestedBy: string;
  channel: string;
  recipientEncrypted: Uint8Array<ArrayBuffer>;
  templateCode: string;
  locale: string;
  variablesEncrypted: Uint8Array<ArrayBuffer>;
  correlationId: string;
  expiresAt: Date;
}

export interface ClaimedDelivery extends NotificationDelivery {
  activeAttemptId: bigint;
}

const view = (delivery: NotificationDelivery): DeliveryView => ({
  deliveryId: delivery.id,
  status: delivery.status.toLowerCase() as DeliveryView['status'],
  attemptCount: delivery.attemptCount,
  nextAttemptAt:
    delivery.status === DeliveryStatus.DELIVERED ||
    delivery.status === DeliveryStatus.DEAD ||
    delivery.status === DeliveryStatus.CANCELLED
      ? null
      : delivery.nextAttemptAt,
  lastErrorCode: delivery.lastErrorCode,
  deliveredAt: delivery.deliveredAt,
  createdAt: delivery.createdAt,
  requestedBy: delivery.requestedBy,
});

export class DeliveryRepository {
  constructor(private readonly db: PrismaClient) {}

  async createOrGet(
    record: NewDeliveryRecord,
  ): Promise<{ delivery: DeliveryView; created: boolean; hashMatches: boolean }> {
    const existing = await this.db.notificationDelivery.findUnique({
      where: {
        requestedBy_idempotencyKey: {
          requestedBy: record.requestedBy,
          idempotencyKey: record.idempotencyKey,
        },
      },
    });
    if (existing)
      return { delivery: view(existing), created: false, hashMatches: existing.requestHash === record.requestHash };
    try {
      const created = await this.db.notificationDelivery.create({ data: record });
      return { delivery: view(created), created: true, hashMatches: true };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const raced = await this.db.notificationDelivery.findUniqueOrThrow({
        where: {
          requestedBy_idempotencyKey: {
            requestedBy: record.requestedBy,
            idempotencyKey: record.idempotencyKey,
          },
        },
      });
      return { delivery: view(raced), created: false, hashMatches: raced.requestHash === record.requestHash };
    }
  }

  async get(id: string): Promise<DeliveryView | null> {
    const delivery = await this.db.notificationDelivery.findUnique({ where: { id } });
    return delivery ? view(delivery) : null;
  }

  async claim(workerId: string): Promise<ClaimedDelivery | null> {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM notifications.notification_deliveries
        WHERE status IN ('pending', 'retrying')
          AND next_attempt_at <= CURRENT_TIMESTAMP
          AND expires_at > CURRENT_TIMESTAMP
        ORDER BY next_attempt_at, created_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      `;
      const id = rows[0]?.id;
      if (!id) return null;
      const delivery = await tx.notificationDelivery.update({
        where: { id },
        data: {
          status: DeliveryStatus.PROCESSING,
          attemptCount: { increment: 1 },
          lockedAt: new Date(),
          lockedBy: workerId,
          lastErrorCode: null,
        },
      });
      const attempt = await tx.deliveryAttempt.create({
        data: { deliveryId: id, attemptNumber: delivery.attemptCount, resultClass: 'processing' },
      });
      return { ...delivery, activeAttemptId: attempt.id };
    });
  }

  async saveRendered(
    id: string,
    workerId: string,
    encrypted: Uint8Array<ArrayBuffer>,
    templateVersion: string,
  ): Promise<void> {
    const updated = await this.db.notificationDelivery.updateMany({
      where: { id, status: DeliveryStatus.PROCESSING, lockedBy: workerId },
      data: { renderedEncrypted: encrypted, templateVersion },
    });
    if (!updated.count) throw new Error('DELIVERY_LOCK_LOST');
  }

  async delivered(delivery: ClaimedDelivery): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const updated = await tx.notificationDelivery.updateMany({
        where: { id: delivery.id, status: DeliveryStatus.PROCESSING, lockedBy: delivery.lockedBy },
        data: {
          status: DeliveryStatus.DELIVERED,
          deliveredAt: new Date(),
          lockedAt: null,
          lockedBy: null,
          lastErrorCode: null,
          lastErrorAt: null,
        },
      });
      if (!updated.count) throw new Error('DELIVERY_LOCK_LOST');
      await tx.deliveryAttempt.update({
        where: { id: delivery.activeAttemptId },
        data: { resultClass: 'delivered', finishedAt: new Date() },
      });
    });
  }

  async failed(
    delivery: ClaimedDelivery,
    failure: { code: string; retryable: boolean; smtpResponseCode?: number },
    nextAttemptAt: Date,
    terminal: boolean,
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const updated = await tx.notificationDelivery.updateMany({
        where: { id: delivery.id, status: DeliveryStatus.PROCESSING, lockedBy: delivery.lockedBy },
        data: {
          status: terminal ? DeliveryStatus.DEAD : DeliveryStatus.RETRYING,
          nextAttemptAt,
          lockedAt: null,
          lockedBy: null,
          lastErrorCode: failure.code,
          lastErrorAt: new Date(),
        },
      });
      if (!updated.count) throw new Error('DELIVERY_LOCK_LOST');
      await tx.deliveryAttempt.update({
        where: { id: delivery.activeAttemptId },
        data: {
          resultClass: failure.code,
          smtpResponseCode: failure.smtpResponseCode,
          finishedAt: new Date(),
        },
      });
    });
  }

  async recoverStale(lockTimeoutMs: number): Promise<number> {
    return this.db.$transaction(async (tx) => {
      const stale = new Date(Date.now() - lockTimeoutMs);
      const recovered = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE notifications.notification_deliveries
        SET status = 'retrying',
            next_attempt_at = CURRENT_TIMESTAMP,
            locked_at = NULL,
            locked_by = NULL,
            last_error_code = 'STALE_PROCESSING_RECOVERED',
            last_error_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE status = 'processing' AND locked_at < ${stale}
        RETURNING id
      `;
      if (recovered.length) {
        await tx.deliveryAttempt.updateMany({
          where: { deliveryId: { in: recovered.map(({ id }) => id) }, finishedAt: null },
          data: { resultClass: 'STALE_PROCESSING_RECOVERED', finishedAt: new Date() },
        });
      }
      return recovered.length;
    });
  }

  async cancelExpired(): Promise<number> {
    const result = await this.db.notificationDelivery.updateMany({
      where: {
        status: { in: [DeliveryStatus.PENDING, DeliveryStatus.RETRYING] },
        expiresAt: { lte: new Date() },
      },
      data: { status: DeliveryStatus.CANCELLED, lastErrorCode: 'DELIVERY_EXPIRED', lastErrorAt: new Date() },
    });
    return result.count;
  }

  async deleteExpired(): Promise<number> {
    const result = await this.db.notificationDelivery.deleteMany({
      where: {
        expiresAt: { lt: new Date() },
        status: { in: [DeliveryStatus.DELIVERED, DeliveryStatus.DEAD, DeliveryStatus.CANCELLED] },
      },
    });
    return result.count;
  }

  async heartbeat(workerId: string): Promise<void> {
    await this.db.workerHeartbeat.upsert({
      where: { workerId },
      create: { workerId },
      update: { lastSeenAt: new Date() },
    });
  }

  async queueStats(): Promise<{ size: number; oldestAgeSeconds: number }> {
    const [size, oldest] = await Promise.all([
      this.db.notificationDelivery.count({
        where: { status: { in: [DeliveryStatus.PENDING, DeliveryStatus.RETRYING, DeliveryStatus.PROCESSING] } },
      }),
      this.db.notificationDelivery.findFirst({
        where: { status: { in: [DeliveryStatus.PENDING, DeliveryStatus.RETRYING] } },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
    ]);
    return { size, oldestAgeSeconds: oldest ? Math.max(0, (Date.now() - oldest.createdAt.valueOf()) / 1_000) : 0 };
  }

  async readiness(workerMaxAgeMs: number): Promise<{ database: boolean; schema: boolean; worker: boolean }> {
    try {
      await this.db.$queryRaw`SELECT 1`;
      const schema = await this.db.$queryRaw<Array<{ table_name: string | null }>>`
        SELECT to_regclass('notifications.notification_deliveries')::text AS table_name
      `;
      const worker = await this.db.workerHeartbeat.findFirst({
        where: { lastSeenAt: { gte: new Date(Date.now() - workerMaxAgeMs) } },
        orderBy: { lastSeenAt: 'desc' },
      });
      return { database: true, schema: Boolean(schema[0]?.table_name), worker: Boolean(worker) };
    } catch {
      return { database: false, schema: false, worker: false };
    }
  }
}
