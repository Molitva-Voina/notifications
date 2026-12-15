import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { startWorkerMetricsServer } from '../src/worker-metrics-server';
import test, { after, beforeEach } from 'node:test';
import { PrismaClient } from '@prisma/client';
import pino from 'pino';
import { DeliveryWorker } from '../src/worker';
import { Vault } from '../src/vault';
import { DeliveryFailure } from '../src/types';
import { NotificationMetrics } from '../src/metrics';
import type { ContentClient } from '../src/content-client';
import type { SmtpSender } from '../src/smtp';
import { DeliveryRepository } from '../src/repository';

const db = new PrismaClient();
const repository = new DeliveryRepository(db);

beforeEach(async () => {
  await db.$connect();
  await db.deliveryAttempt.deleteMany();
  await db.notificationDelivery.deleteMany();
  await db.workerHeartbeat.deleteMany();
});

after(async () => {
  await db.deliveryAttempt.deleteMany();
  await db.notificationDelivery.deleteMany();
  await db.workerHeartbeat.deleteMany();
  await db.$disconnect();
});

test('database idempotency, SKIP LOCKED claim and stale recovery are durable', async () => {
  const record = sampleRecord();
  const first = await repository.createOrGet(record);
  const repeated = await repository.createOrGet(record);
  const conflict = await repository.createOrGet({ ...record, requestHash: 'b'.repeat(64) });
  assert.equal(first.created, true);
  assert.equal(repeated.created, false);
  assert.equal(first.delivery.deliveryId, repeated.delivery.deliveryId);
  assert.equal(conflict.hashMatches, false);
  assert.equal(await db.notificationDelivery.count(), 1);

  const claimed = await repository.claim('integration-worker');
  assert.ok(claimed);
  assert.equal(claimed.attemptCount, 1);
  assert.equal(await repository.claim('other-worker'), null);

  await db.notificationDelivery.update({
    where: { id: claimed.id },
    data: { lockedAt: new Date(Date.now() - 60_000) },
  });
  assert.equal(await repository.recoverStale(1_000), 1);
  const recovered = await repository.get(claimed.id);
  assert.equal(recovered?.status, 'retrying');
  assert.equal(recovered?.lastErrorCode, 'STALE_PROCESSING_RECOVERED');
  const attempt = await db.deliveryAttempt.findFirstOrThrow({ where: { deliveryId: claimed.id } });
  assert.equal(attempt.resultClass, 'STALE_PROCESSING_RECOVERED');
  assert.ok(attempt.finishedAt);
});

function sampleRecord() {
  return {
    idempotencyKey: randomUUID(),
    requestHash: 'a'.repeat(64),
    requestedBy: 'identity',
    channel: 'email',
    recipientEncrypted: Uint8Array.from([1, 2, 3]),
    templateCode: 'identity.password-reset',
    locale: 'ru',
    variablesEncrypted: Uint8Array.from([4, 5, 6]),
    correlationId: randomUUID(),
    expiresAt: new Date(Date.now() + 86_400_000),
  };
}

async function scenario(send: () => Promise<number>, lockTimeoutMs = 60000, concurrency = 1, heartbeatMs = 1000) {
  const vault = new Vault(Buffer.alloc(32, 1).toString('base64'));
  const { delivery } = await repository.createOrGet({
    ...sampleRecord(),
    recipientEncrypted: vault.encryptJson({ email: 'recipient@example.test' }),
    variablesEncrypted: vault.encryptJson({}),
  });
  const metrics = new NotificationMetrics();
  const worker = new DeliveryWorker({
    repository,
    vault,
    content: {
      render: async () => ({ rendered: { subject: 'Test', text: 'Text', html: 'Text' }, version: '1' }),
    } as unknown as ContentClient,
    smtp: { send, close() {} } as unknown as SmtpSender,
    metrics,
    logger: pino({ level: 'silent' }),
    config: {
      pollMs: 10,
      concurrency,
      heartbeatMs,
      maintenanceMs: 1000,
      lockTimeoutMs,
      maxAttempts: 3,
      retryBaseMs: 10,
      retryMaxMs: 20,
    },
  });
  return { worker, metrics, id: delivery.deliveryId };
}

test('accepted SMTP is not resent when saving the result fails before or after commit', async (t) => {
  let sends = 0;
  let writes = 0;
  const { worker, id } = await scenario(async () => {
    sends++;
    return 250;
  });
  const save = repository.delivered.bind(repository);
  t.mock.method(repository, 'delivered', async (...args: Parameters<typeof save>) => {
    writes++;
    if (writes === 1) throw Error('database offline');
    await save(...args);
    if (writes === 2) throw Error('commit response lost');
  });
  await worker.tick();
  assert.equal((await repository.get(id))?.status, 'delivered');
  assert.equal(await worker.tick(), false);
  assert.equal(sends, 1);
  assert.equal(writes, 3);
  const attempt = await db.deliveryAttempt.findFirstOrThrow({ where: { deliveryId: id } });
  assert.equal(attempt.smtpResponseCode, 250);
  assert.equal(attempt.resultClass, 'delivered');
});

test('accepted SMTP stays quarantined if the database is offline until the claim expires', async (t) => {
  let sends = 0;
  const { worker, id } = await scenario(async () => {
    sends++;
    return 250;
  }, 1);
  t.mock.method(repository, 'delivered', async () => {
    throw Error('database offline');
  });
  await worker.tick();
  assert.equal((await repository.get(id))?.status, 'processing');
  await db.notificationDelivery.update({ where: { id }, data: { lockedAt: new Date(0) } });
  assert.equal(await repository.recoverStale(1000), 1);
  assert.equal((await repository.get(id))?.lastErrorCode, 'SMTP_OUTCOME_UNKNOWN');
  assert.equal(await worker.tick(), false);
  assert.equal(sends, 1);
});

test('restart after SMTP handoff cannot automatically redeliver an ambiguous attempt', async () => {
  const { id } = await scenario(async () => 250);
  const claimed = await repository.claim('worker-1');
  assert.ok(claimed);
  await repository.beginSmtp(claimed);
  await db.notificationDelivery.update({ where: { id }, data: { lockedAt: new Date(0) } });
  assert.equal(await repository.recoverStale(1000), 1);
  assert.equal(await repository.claim('worker-2'), null);
  const result = await repository.get(id);
  assert.equal(result?.status, 'dead');
  assert.equal(result.lastErrorCode, 'SMTP_OUTCOME_UNKNOWN');
  await assert.rejects(repository.delivered(claimed), /DELIVERY_LOCK_LOST/);
});

test('stale claim from the same worker cannot send or confirm another attempt', async () => {
  const { id } = await scenario(async () => 250);
  const first = await repository.claim('worker');
  assert.ok(first);
  await db.notificationDelivery.update({ where: { id }, data: { lockedAt: new Date(0) } });
  await repository.recoverStale(1000);
  const second = await repository.claim('worker');
  assert.ok(second);
  await assert.rejects(repository.beginSmtp(first), /DELIVERY_LOCK_LOST/);
  await assert.rejects(repository.delivered(first), /DELIVERY_LOCK_LOST/);
  await repository.beginSmtp(second);
  await repository.delivered(second, 250);
  assert.equal((await repository.get(id))?.status, 'delivered');
});

test('explicit temporary SMTP rejection remains retryable', async () => {
  const { worker, id } = await scenario(async () => {
    throw new DeliveryFailure('SMTP_TEMPORARY', true, 450);
  });
  await worker.tick();
  assert.equal((await repository.get(id))?.status, 'retrying');
});

test('loss of the final response is quarantined for reconciliation', async () => {
  const { worker, id } = await scenario(async () => {
    throw new Error('lost final response');
  });
  await worker.tick();
  assert.equal((await repository.get(id))?.lastErrorCode, 'SMTP_OUTCOME_UNKNOWN');
  assert.equal(await repository.claim('new-worker'), null);
});

test('concurrent stale recovery separates attempts before and after the SMTP handoff', async () => {
  const { id: safe } = await scenario(async () => 250);
  const waiting = await repository.claim('worker');
  assert.ok(waiting);
  const { id: unknown } = await scenario(async () => 250);
  const sending = await repository.claim('worker');
  assert.ok(sending);
  await repository.beginSmtp(sending);
  await db.notificationDelivery.updateMany({
    where: { id: { in: [safe, unknown] } },
    data: { lockedAt: new Date(0) },
  });
  const counts = await Promise.all([repository.recoverStale(1000), repository.recoverStale(1000)]);
  assert.equal(counts[0] + counts[1], 2);
  assert.equal((await repository.get(safe))?.status, 'retrying');
  assert.equal((await repository.get(unknown))?.lastErrorCode, 'SMTP_OUTCOME_UNKNOWN');
  assert.equal((await repository.claim('other'))?.id, safe);
  assert.equal(await repository.claim('another'), null);
  await assert.rejects(repository.beginSmtp(waiting), /DELIVERY_LOCK_LOST/);
  await assert.rejects(repository.delivered(sending, 250), /DELIVERY_LOCK_LOST/);
});

test('two available slots admit two concurrent commands and still allow replay', async () => {
  const bounded = new DeliveryRepository(db, 2);
  const records = Array.from({ length: 6 }, sampleRecord);
  const writes = await Promise.allSettled(records.map((record) => bounded.createOrGet(record)));
  assert.equal(writes.filter((r) => r.status === 'fulfilled').length, 2);
  for (const result of writes) if (result.status === 'rejected') assert.equal(result.reason.code, 'QUEUE_FULL');
  const accepted = records[writes.findIndex((r) => r.status === 'fulfilled')];
  assert.ok(accepted);
  assert.equal((await bounded.createOrGet(accepted)).created, false);
  assert.equal((await bounded.createOrGet({ ...accepted, requestHash: 'f'.repeat(64) })).hashMatches, false);
  assert.equal((await bounded.queueStats()).size, 2);
});

test('a stalled SMTP slot does not delay a heartbeat or a free slot', { timeout: 8000 }, async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let count = 0;
  const { worker } = await scenario(
    async () => {
      if (++count === 1) await gate;
      return 250;
    },
    60000,
    2,
    30,
  );
  for (let i = 0; i < 4; i++) await scenario(async () => 250);
  const start = Date.now();
  worker.start();
  try {
    while (count < 5 || Date.now() - start < 150) {
      assert.ok(Date.now() - start < 4000);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const heart = await db.workerHeartbeat.findFirstOrThrow();
    assert.ok(heart.lastSeenAt.getTime() > start + 50);
    assert.equal(await db.notificationDelivery.count({ where: { status: 'PROCESSING' } }), 1);
  } finally {
    release();
    await worker.stop();
  }
  assert.equal(await db.notificationDelivery.count({ where: { status: 'DELIVERED' } }), 5);
});

for (const temporary of [true, false]) {
  test(`only the worker endpoint reports a ${temporary ? 'temporary' : 'permanent'} SMTP rejection`, async (t) => {
    const code = temporary ? 'SMTP_TEMPORARY' : 'SMTP_PERMANENT';
    const { worker, metrics } = await scenario(async () => {
      throw new DeliveryFailure(code, temporary, temporary ? 450 : 550);
    });
    const apiMetrics = new NotificationMetrics();
    const server = startWorkerMetricsServer(0, metrics, 'test-metrics');
    t.after(() => {
      server.close();
    });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/metrics`;
    assert.equal((await fetch(url)).status, 401);
    await worker.tick();
    const response = await fetch(url, { headers: { authorization: 'Bearer test-metrics' } });
    assert.equal(response.status, 200);
    const text = await response.text();
    const sample = `notifications_smtp_errors_total{error_class="${code}"} 1`;
    assert.ok(
      text.includes(sample),
      text
        .split('\n')
        .filter((l) => l.includes('smtp_errors'))
        .join('\n'),
    );
    assert.ok(text.includes(`notifications_delivery_outcomes_total{status="${temporary ? 'retrying' : 'dead'}"} 1`));
    assert.ok(!(await apiMetrics.registry.metrics()).includes(sample));
  });
}
