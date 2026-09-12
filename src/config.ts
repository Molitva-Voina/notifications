import { createHash } from 'node:crypto';

const bool = (value: string | undefined, fallback = false): boolean =>
  value == null ? fallback : /^(1|true|yes)$/i.test(value);

const int = (value: string | undefined, fallback: number, min = 0): number => {
  const parsed = Number.parseInt(value ?? String(fallback), 10);
  if (!Number.isFinite(parsed) || parsed < min) throw new Error(`Invalid numeric configuration: ${value}`);
  return parsed;
};

const list = (value: string | undefined, fallback: string[] = []): string[] =>
  value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : fallback;

const pem = (value: string | undefined): string | undefined => value?.replace(/\\n/g, '\n');

const parseJwksUrls = (): Record<string, string> => {
  const production = process.env.NODE_ENV === 'production';
  const configured = process.env.SERVICE_JWKS_URLS_JSON
    ? (JSON.parse(process.env.SERVICE_JWKS_URLS_JSON) as Record<string, string>)
    : {};
  return {
    identity:
      process.env.IDENTITY_SERVICE_JWKS_URL ??
      configured.identity ??
      (production ? '' : 'http://identity:3000/.well-known/service-jwks.json'),
    content:
      process.env.CONTENT_SERVICE_JWKS_URL ??
      configured.content ??
      (production ? '' : 'http://content:3002/.well-known/service-jwks.json'),
    community:
      process.env.COMMUNITY_SERVICE_JWKS_URL ??
      configured.community ??
      (production ? '' : 'http://community:3001/.well-known/service-jwks.json'),
    prayer:
      process.env.PRAYER_SERVICE_JWKS_URL ??
      configured.prayer ??
      (production ? '' : 'http://prayer:3003/.well-known/service-jwks.json'),
    ...configured,
  };
};

const nodeEnv = process.env.NODE_ENV ?? 'development';
const developmentEncryptionKey = createHash('sha256').update('notifications-development-only-key').digest('base64');

export const settings = {
  deployment: {
    docker: bool(process.env.DOCKER),
    dockerRaw: process.env.DOCKER,
  },
  api: {
    port: int(process.env.API_PORT, 3005, 1),
    serviceName: process.env.API_SERVICE_NAME ?? 'notifications',
    nodeEnv,
    trustProxy: bool(process.env.TRUST_PROXY),
    jsonLimit: process.env.JSON_LIMIT ?? '128kb',
    logLevel: process.env.API_LOGGER_LEVEL ?? 'info',
  },
  databaseUrl: process.env.DATABASE_URL ?? '',
  auth: {
    issuer: process.env.SERVICE_JWT_ISSUER ?? 'molitva-services',
    audience: process.env.SERVICE_JWT_AUDIENCE ?? 'notifications-internal',
    allowedSubjects: list(process.env.ALLOWED_SERVICE_SUBJECTS, ['identity', 'content', 'community', 'prayer']),
    adminSubjects: list(process.env.ADMIN_SERVICE_SUBJECTS, ['notifications-admin']),
    jwksUrls: parseJwksUrls(),
    jwksTtlMs: int(process.env.SERVICE_JWKS_TTL_MS, 60_000, 1_000),
    requestTimeoutMs: int(process.env.SERVICE_JWKS_TIMEOUT_MS, 5_000, 100),
    maxTokenTtlSeconds: Math.min(int(process.env.SERVICE_JWT_MAX_TTL_SECONDS, 300, 1), 300),
    clockToleranceSeconds: int(process.env.SERVICE_JWT_CLOCK_TOLERANCE_SECONDS, 30, 0),
  },
  outboundAuth: {
    issuer: process.env.SERVICE_JWT_ISSUER ?? 'molitva-services',
    subject: process.env.NOTIFICATIONS_SERVICE_SUBJECT ?? 'notifications',
    audience: process.env.CONTENT_SERVICE_AUDIENCE ?? 'content-internal',
    keyId: process.env.NOTIFICATIONS_SERVICE_KEY_ID ?? '',
    privateKey: pem(process.env.NOTIFICATIONS_SERVICE_PRIVATE_KEY),
    publicKey: pem(process.env.NOTIFICATIONS_SERVICE_PUBLIC_KEY),
    ttlSeconds: int(process.env.SERVICE_JWT_TTL_SECONDS, 120, 30),
    developmentToken: process.env.CONTENT_SERVICE_TOKEN ?? '',
  },
  content: {
    baseUrl: process.env.CONTENT_BASE_URL ?? (nodeEnv === 'production' ? '' : 'http://content:3002'),
    timeoutMs: int(process.env.CONTENT_TIMEOUT_MS, 5_000, 100),
  },
  smtp: {
    host: process.env.SMTP_HOST ?? 'mailpit',
    port: int(process.env.SMTP_PORT, 1025, 1),
    secure: bool(process.env.SMTP_SECURE, false),
    requireTls: bool(process.env.SMTP_REQUIRE_TLS, nodeEnv === 'production'),
    username: process.env.SMTP_USERNAME ?? '',
    password: process.env.SMTP_PASSWORD ?? '',
    fromAddress: process.env.MAIL_FROM_ADDRESS ?? 'no-reply@example.test',
    fromName: process.env.MAIL_FROM_NAME ?? 'Молитва',
    replyTo: process.env.MAIL_REPLY_TO,
    connectionTimeoutMs: int(process.env.SMTP_CONNECTION_TIMEOUT_MS, 10_000, 100),
    socketTimeoutMs: int(process.env.SMTP_SOCKET_TIMEOUT_MS, 30_000, 100),
  },
  encryption: {
    key: process.env.NOTIFICATIONS_ENCRYPTION_KEY ?? (nodeEnv === 'production' ? '' : developmentEncryptionKey),
  },
  delivery: {
    maxVariablesBytes: int(process.env.MAX_VARIABLES_BYTES, 32 * 1024, 1),
    retentionDays: int(process.env.DELIVERY_RETENTION_DAYS, 30, 1),
    queueMaxSize: int(process.env.QUEUE_MAX_SIZE, 100_000, 1),
    maxAttempts: int(process.env.DELIVERY_MAX_ATTEMPTS, 8, 1),
    retryBaseMs: int(process.env.RETRY_BASE_MS, 5_000, 100),
    retryMaxMs: int(process.env.RETRY_MAX_MS, 3_600_000, 100),
    lockTimeoutMs: int(process.env.PROCESSING_LOCK_TIMEOUT_MS, 5 * 60_000, 1_000),
  },
  worker: {
    metricsPort: int(process.env.WORKER_METRICS_PORT, 3006, 1),
    pollMs: int(process.env.WORKER_POLL_MS, 1_000, 50),
    concurrency: int(process.env.WORKER_CONCURRENCY, 4, 1),
    heartbeatMs: int(process.env.WORKER_HEARTBEAT_MS, 5_000, 500),
    healthMaxAgeMs: int(process.env.WORKER_HEALTH_MAX_AGE_SECONDS, 30, 1) * 1_000,
    maintenanceMs: int(process.env.WORKER_MAINTENANCE_MS, 60_000, 1_000),
  },
  metrics: {
    bearerToken: process.env.METRICS_BEARER_TOKEN ?? '',
  },
} as const;

const unsafeProductionUrl = (value: string): boolean => {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return ['localhost', '127.0.0.1', '::1'].includes(hostname) || hostname.endsWith('.test');
  } catch {
    return true;
  }
};

const validateDeploymentUrl = (name: string, value: string): void => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!settings.deployment.docker) {
    if (parsed.protocol !== 'https:') throw new Error(`${name} must use HTTPS when DOCKER=false`);
  } else {
    if (parsed.protocol !== 'http:') throw new Error(`${name} must use HTTP when DOCKER=true`);
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(hostname)) {
      throw new Error(`${name} must use a Docker DNS service name when DOCKER=true`);
    }
  }
  if (['localhost', '127.0.0.1', '::1'].includes(hostname) || hostname.endsWith('.test')) {
    throw new Error(`${name} cannot be local/test in production`);
  }
};

export function validateConfiguration(): void {
  if (!settings.databaseUrl) throw new Error('DATABASE_URL is required');
  const key = Buffer.from(settings.encryption.key, 'base64');
  if (key.length !== 32) throw new Error('NOTIFICATIONS_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  if (settings.outboundAuth.ttlSeconds > 300) throw new Error('SERVICE_JWT_TTL_SECONDS must be <= 300');
  if (settings.delivery.retryBaseMs > settings.delivery.retryMaxMs)
    throw new Error('RETRY_BASE_MS exceeds RETRY_MAX_MS');
  if (settings.api.nodeEnv !== 'production') return;

  if (!/^(true|false)$/i.test(String(settings.deployment.dockerRaw ?? '')))
    throw new Error('DOCKER must be explicitly true or false in production');

  if (!settings.smtp.username || !settings.smtp.password)
    throw new Error('SMTP credentials are required in production');
  if (!settings.metrics.bearerToken) throw new Error('METRICS_BEARER_TOKEN is required in production');
  if (key.equals(Buffer.alloc(32)))
    throw new Error('Development NOTIFICATIONS_ENCRYPTION_KEY is forbidden in production');
  if (settings.smtp.fromAddress.endsWith('.test'))
    throw new Error('Production MAIL_FROM_ADDRESS cannot use a test domain');
  if (!settings.smtp.secure && !settings.smtp.requireTls) throw new Error('Production SMTP must use TLS');
  if (!settings.outboundAuth.privateKey || !settings.outboundAuth.keyId)
    throw new Error('Notifications outbound RS256 key is required in production');
  for (const subject of [...settings.auth.allowedSubjects, ...settings.auth.adminSubjects]) {
    const url = settings.auth.jwksUrls[subject];
    if (!url || unsafeProductionUrl(url)) throw new Error(`Safe production JWKS URL is required for ${subject}`);
    validateDeploymentUrl(`JWKS URL for ${subject}`, url);
  }
  if (!settings.content.baseUrl || unsafeProductionUrl(settings.content.baseUrl))
    throw new Error('Production CONTENT_BASE_URL cannot be local/test');
  validateDeploymentUrl('CONTENT_BASE_URL', settings.content.baseUrl);
}
