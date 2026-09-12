import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { DeliveryRepository } from '../src/repository';

const db = new PrismaClient();
const repository = new DeliveryRepository(db);

before(async () => {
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
  const record = {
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
