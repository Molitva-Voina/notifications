import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import test from 'node:test';
import { canonicalJson, requestHash } from '../src/canonical';
import { DeliveryService } from '../src/delivery-service';
import { AppError } from '../src/errors';
import { ServiceJwtVerifier } from '../src/jwks';
import type { NewDeliveryRecord } from '../src/repository';
import { validateDeliveryRequest, validateIdempotencyKey } from '../src/validation';
import { Vault } from '../src/vault';
import { retryDelayMs } from '../src/worker';

test('canonical hashing is independent from object key order', () => {
  assert.equal(canonicalJson({ z: 1, a: { y: true, x: 2 } }), '{"a":{"x":2,"y":true},"z":1}');
  assert.equal(requestHash({ b: 2, a: 1 }), requestHash({ a: 1, b: 2 }));
});

test('vault encrypts and authenticates JSON', () => {
  const vault = new Vault(Buffer.alloc(32, 7).toString('base64'));
  const encrypted = vault.encryptJson({ email: 'private@example.org', token: 'secret' });
  assert.equal(Buffer.from(encrypted).includes(Buffer.from('private@example.org')), false);
  assert.deepEqual(vault.decryptJson(encrypted), { email: 'private@example.org', token: 'secret' });
  encrypted[encrypted.length - 1] = encrypted[encrypted.length - 1]! ^ 1;
  assert.throws(() => vault.decryptJson(encrypted));
});

test('request validation rejects unknown fields and normalizes email', () => {
  const valid = validateDeliveryRequest(
    {
      channel: 'email',
      recipient: { email: 'User@Example.org' },
      templateCode: 'identity.password-reset',
      locale: 'ru',
      variables: { resetUrl: 'https://example.org/reset/token' },
      requestedBy: 'identity',
    },
    32_768,
  );
  assert.equal(valid.recipient.email, 'user@example.org');
  assert.equal(validateIdempotencyKey(randomUUID()).length, 36);
  assert.throws(
    () => validateDeliveryRequest({ ...valid, from: 'attacker@example.org' }, 32_768),
    (error: unknown) => error instanceof AppError && error.code === 'REQUEST_FIELD_UNKNOWN',
  );
});

test('retry delay is capped exponential jitter', () => {
  assert.equal(
    retryDelayMs(1, 1_000, 10_000, () => 0),
    500,
  );
  assert.equal(
    retryDelayMs(5, 1_000, 10_000, () => 0.999),
    9_995,
  );
});

test('delivery service enforces idempotency hash and subject binding', async () => {
  const vault = new Vault(Buffer.alloc(32, 1).toString('base64'));
  const records = new Map<string, { record: NewDeliveryRecord; id: string }>();
  const repository = {
    async createOrGet(record: NewDeliveryRecord) {
      const key = `${record.requestedBy}:${record.idempotencyKey}`;
      const found = records.get(key);
      if (found) {
        return {
          created: false,
          hashMatches: found.record.requestHash === record.requestHash,
          delivery: {
            deliveryId: found.id,
            status: 'pending' as const,
            attemptCount: 0,
            nextAttemptAt: new Date(),
            lastErrorCode: null,
            deliveredAt: null,
            createdAt: new Date(),
            requestedBy: record.requestedBy,
          },
        };
      }
      const id = randomUUID();
      records.set(key, { record, id });
      return {
        created: true,
        hashMatches: true,
        delivery: {
          deliveryId: id,
          status: 'pending' as const,
          attemptCount: 0,
          nextAttemptAt: new Date(),
          lastErrorCode: null,
          deliveredAt: null,
          createdAt: new Date(),
          requestedBy: record.requestedBy,
        },
      };
    },
    async get() {
      return null;
    },
  };
  const service = new DeliveryService(repository, vault, 30);
  const request = {
    channel: 'email' as const,
    recipient: { email: 'user@example.org' },
    templateCode: 'identity.password-reset',
    locale: 'ru',
    variables: { resetUrl: 'https://example.org/a' },
    requestedBy: 'identity',
  };
  const key = randomUUID();
  const first = await service.create(request, key, 'identity', 'correlation-1');
  const replay = await service.create(request, key, 'identity', 'correlation-2');
  assert.equal(first.deliveryId, replay.deliveryId);
  await assert.rejects(
    () => service.create({ ...request, variables: { resetUrl: 'https://example.org/b' } }, key, 'identity', 'c'),
    (error: unknown) => error instanceof AppError && error.statusCode === 409,
  );
  await assert.rejects(
    () => service.create(request, randomUUID(), 'prayer', 'c'),
    (error: unknown) => error instanceof AppError && error.statusCode === 403,
  );
});

test('service JWT verifies RS256 claims, scope, audience and cached key lookup', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'identity-test-1', use: 'sig', alg: 'RS256' };
  const now = Math.floor(Date.now() / 1_000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = (audience = 'notifications-internal') => {
    const header = encode({ alg: 'RS256', typ: 'JWT', kid: jwk.kid });
    const payload = encode({
      iss: 'molitva-services',
      sub: 'identity',
      aud: audience,
      iat: now,
      nbf: now - 1,
      exp: now + 120,
      scope: 'notifications:deliver',
    });
    const input = `${header}.${payload}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
  };
  let fetches = 0;
  const verifier = new ServiceJwtVerifier({
    issuer: 'molitva-services',
    audience: 'notifications-internal',
    allowedSubjects: ['identity'],
    adminSubjects: [],
    jwksUrls: { identity: 'https://identity.example/jwks' },
    jwksTtlMs: 60_000,
    requestTimeoutMs: 1_000,
    maxTokenTtlSeconds: 300,
    clockToleranceSeconds: 0,
    now: () => now * 1_000,
    fetcher: async () => {
      fetches += 1;
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    },
  });
  const claims = await verifier.verify(token());
  assert.equal(claims.subject, 'identity');
  assert.equal(claims.scopes.has('notifications:deliver'), true);
  assert.equal(fetches, 1);
  await verifier.verify(token());
  assert.equal(fetches, 1);
  await assert.rejects(
    () => verifier.verify(token('wrong-audience')),
    (error: unknown) => error instanceof AppError && error.statusCode === 401,
  );
});

test('SMTP connection lost after DATA is not a safe retry', async (t) => {
  const { createServer } = await import('node:net');
  const { SmtpSender } = await import('../src/smtp.js');
  const id = randomUUID();
  let accepted = '';
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('220 test ready\r\n');
    let body = false;
    let pending = '';
    socket.on('data', (chunk) => {
      pending += chunk;
      while (pending.includes('\r\n')) {
        const end = pending.indexOf('\r\n');
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (body) {
          if (line === '.') {
            socket.end();
            return;
          }
          accepted += line + '\n';
        } else if (line === 'DATA') {
          body = true;
          socket.write('354 send data\r\n');
        } else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const smtp = new SmtpSender({
    host: '127.0.0.1',
    port,
    secure: false,
    requireTls: false,
    username: '',
    password: '',
    fromAddress: 'mail@example.test',
    fromName: 'Test',
    connectionTimeoutMs: 2000,
    socketTimeoutMs: 2000,
  });
  t.after(() => smtp.close());
  await assert.rejects(
    smtp.send('user@example.test', { subject: 'Test', text: 'Test', html: 'Test' }, randomUUID(), id),
    { code: 'SMTP_OUTCOME_UNKNOWN', retryable: false },
  );
  assert.ok(accepted.includes('<' + id + '@example.test>'));
});
