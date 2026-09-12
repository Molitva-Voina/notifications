import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import test, { after, before } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import { ContentClient } from '../src/content-client';
import { DeliveryService } from '../src/delivery-service';
import { ServiceJwtVerifier } from '../src/jwks';
import { logger } from '../src/logger';
import { NotificationMetrics } from '../src/metrics';
import { DeliveryRepository } from '../src/repository';
import type { OutboundServiceToken } from '../src/service-token';
import { SmtpSender } from '../src/smtp';
import { Vault } from '../src/vault';
import { DeliveryWorker } from '../src/worker';

const db = new PrismaClient();
let contentServer: Server | undefined;
let apiServer: Server | undefined;

const listen = async (server: Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });

const close = async (server: Server | undefined): Promise<void> =>
  new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));

before(async () => {
  await db.$connect();
  await db.deliveryAttempt.deleteMany();
  await db.notificationDelivery.deleteMany();
  await db.workerHeartbeat.deleteMany();
});

after(async () => {
  await close(apiServer);
  await close(contentServer);
  await db.deliveryAttempt.deleteMany();
  await db.notificationDelivery.deleteMany();
  await db.workerHeartbeat.deleteMany();
  await db.$disconnect();
});

test('HTTP command is idempotent and worker renders through Content then submits SMTP', async () => {
  contentServer = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      assert.match(req.url ?? '', /\/internal\/v1\/notification-templates\/identity.password-reset\/render/);
      assert.deepEqual(JSON.parse(body), {
        locale: 'ru',
        variables: { resetUrl: 'https://example.org/reset/opaque' },
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { subject: 'Reset', bodyHtml: '<p>Reset</p>', bodyText: 'Reset' } }));
    });
  });
  const contentPort = await listen(contentServer);

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'identity-e2e-1', use: 'sig', alg: 'RS256' };
  const metrics = new NotificationMetrics();
  const repository = new DeliveryRepository(db);
  const vault = new Vault(Buffer.alloc(32, 9).toString('base64'));
  const tokenStub = { get: () => 'content-test-token', jwks: () => null } as unknown as OutboundServiceToken;
  const content = new ContentClient(`http://127.0.0.1:${contentPort}`, 2_000, tokenStub);
  const smtp = new SmtpSender({
    host: process.env.SMTP_HOST ?? '127.0.0.1',
    port: Number(process.env.SMTP_PORT ?? 1025),
    secure: false,
    requireTls: false,
    username: '',
    password: '',
    fromAddress: 'no-reply@example.test',
    fromName: 'Molitva',
    connectionTimeoutMs: 2_000,
    socketTimeoutMs: 2_000,
  });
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
    fetcher: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
  });
  const deliveries = new DeliveryService(repository, vault, 30);
  const app = createApp({ deliveries, repository, verifier, tokens: tokenStub, metrics });
  apiServer = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => apiServer!.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(apiServer.address() as { port: number }).port}`;

  const now = Math.floor(Date.now() / 1_000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'JWT', kid: jwk.kid });
  const claims = encode({
    iss: 'molitva-services',
    sub: 'identity',
    aud: 'notifications-internal',
    iat: now,
    nbf: now - 1,
    exp: now + 120,
    scope: 'notifications:deliver',
  });
  const input = `${header}.${claims}`;
  const serviceToken = `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
  const idempotencyKey = randomUUID();
  const command = {
    channel: 'email',
    recipient: { email: 'recipient@example.org' },
    templateCode: 'identity.password-reset',
    locale: 'ru',
    variables: { resetUrl: 'https://example.org/reset/opaque' },
    requestedBy: 'identity',
  };
  const sendCommand = () =>
    fetch(`${baseUrl}/internal/v1/deliveries`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${serviceToken}`,
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify(command),
    });
  const first = await sendCommand();
  const repeated = await sendCommand();
  assert.equal(first.status, 202);
  assert.equal(repeated.status, 202);
  const accepted = (await first.json()) as { deliveryId: string };
  const repeatedBody = (await repeated.json()) as { deliveryId: string };
  assert.equal(repeatedBody.deliveryId, accepted.deliveryId);
  assert.equal(await db.notificationDelivery.count(), 1);

  const worker = new DeliveryWorker({
    repository,
    content,
    smtp,
    vault,
    metrics,
    logger,
    config: {
      pollMs: 10,
      concurrency: 1,
      heartbeatMs: 100,
      maintenanceMs: 60_000,
      lockTimeoutMs: 5_000,
      maxAttempts: 3,
      retryBaseMs: 100,
      retryMaxMs: 1_000,
    },
  });
  assert.equal(await worker.tick(), true);

  const status = await fetch(`${baseUrl}/internal/v1/deliveries/${accepted.deliveryId}`, {
    headers: { authorization: `Bearer ${serviceToken}` },
  });
  assert.equal(status.status, 200);
  assert.equal(((await status.json()) as { status: string }).status, 'delivered');
  const stored = await db.notificationDelivery.findUniqueOrThrow({ where: { id: accepted.deliveryId } });
  assert.equal(stored.templateVersion?.startsWith('sha256:'), true);
  assert.equal(Buffer.from(stored.recipientEncrypted).includes(Buffer.from('recipient@example.org')), false);
  await worker.stop();
});
