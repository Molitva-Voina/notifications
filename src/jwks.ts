import { constants, createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { errors } from './errors';
import type { AuthenticatedService } from './types';

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
  typ?: unknown;
}

interface JwtClaims extends Record<string, unknown> {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
  scope?: unknown;
}

interface JwksDocument {
  keys: JsonWebKey[];
}

interface CacheEntry {
  expiresAt: number;
  keys: Map<string, JsonWebKey>;
}

const decodeJson = <T>(segment: string): T => JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as T;

export class ServiceJwtVerifier {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly options: {
      issuer: string;
      audience: string;
      allowedSubjects: string[];
      adminSubjects: string[];
      jwksUrls: Record<string, string>;
      jwksTtlMs: number;
      requestTimeoutMs: number;
      maxTokenTtlSeconds: number;
      clockToleranceSeconds: number;
      fetcher?: typeof fetch;
      now?: () => number;
    },
  ) {}

  private async loadKeys(subject: string, force = false): Promise<Map<string, JsonWebKey>> {
    const cached = this.cache.get(subject);
    if (!force && cached && cached.expiresAt > Date.now()) return cached.keys;
    const url = this.options.jwksUrls[subject];
    if (!url) throw errors.forbidden('SERVICE_SUBJECT_FORBIDDEN', 'Сервис не разрешён');
    let response: Response;
    try {
      response = await (this.options.fetcher ?? fetch)(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.options.requestTimeoutMs),
      });
    } catch {
      throw errors.unauthorized('SERVICE_JWKS_UNAVAILABLE', 'Ключи сервиса временно недоступны');
    }
    if (!response.ok) throw errors.unauthorized('SERVICE_JWKS_UNAVAILABLE', 'Ключи сервиса временно недоступны');
    let document: JwksDocument;
    try {
      document = (await response.json()) as JwksDocument;
    } catch {
      throw errors.unauthorized('SERVICE_JWKS_INVALID', 'Некорректный JWKS');
    }
    if (!Array.isArray(document.keys)) throw errors.unauthorized('SERVICE_JWKS_INVALID', 'Некорректный JWKS');
    const keys = new Map<string, JsonWebKey>();
    for (const key of document.keys) {
      if (
        key.kty === 'RSA' &&
        key.use !== 'enc' &&
        (key.alg == null || key.alg === 'RS256') &&
        typeof key.kid === 'string' &&
        key.kid
      ) {
        keys.set(key.kid, key);
      }
    }
    this.cache.set(subject, { keys, expiresAt: Date.now() + this.options.jwksTtlMs });
    return keys;
  }

  private validSignature(signingInput: string, signature: string, key: JsonWebKey): boolean {
    try {
      return verify(
        'RSA-SHA256',
        Buffer.from(signingInput),
        { key: createPublicKey({ key, format: 'jwk' }), padding: constants.RSA_PKCS1_PADDING },
        Buffer.from(signature, 'base64url'),
      );
    } catch {
      return false;
    }
  }

  async verify(token: string): Promise<AuthenticatedService> {
    const parts = token.split('.');
    if (parts.length !== 3) throw errors.unauthorized('SERVICE_AUTH_INVALID', 'Некорректный service token');
    let header: JwtHeader;
    let claims: JwtClaims;
    try {
      header = decodeJson<JwtHeader>(parts[0]!);
      claims = decodeJson<JwtClaims>(parts[1]!);
    } catch {
      throw errors.unauthorized('SERVICE_AUTH_INVALID', 'Некорректный service token');
    }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid)
      throw errors.unauthorized('SERVICE_AUTH_INVALID', 'Разрешён только RS256 с kid');
    if (typeof claims.sub !== 'string') throw errors.unauthorized('SERVICE_AUTH_INVALID', 'Отсутствует subject');
    const knownSubjects = [...this.options.allowedSubjects, ...this.options.adminSubjects];
    if (!knownSubjects.includes(claims.sub)) throw errors.forbidden('SERVICE_SUBJECT_FORBIDDEN', 'Сервис не разрешён');

    const signingInput = `${parts[0]}.${parts[1]}`;
    let keys = await this.loadKeys(claims.sub);
    let key = keys.get(header.kid);
    let signatureValid = key ? this.validSignature(signingInput, parts[2]!, key) : false;
    if (!signatureValid) {
      keys = await this.loadKeys(claims.sub, true);
      key = keys.get(header.kid);
      signatureValid = key ? this.validSignature(signingInput, parts[2]!, key) : false;
    }
    if (!signatureValid) throw errors.unauthorized('SERVICE_AUTH_INVALID', 'Подпись service token недействительна');

    const now = Math.floor((this.options.now?.() ?? Date.now()) / 1_000);
    const tolerance = this.options.clockToleranceSeconds;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (
      claims.iss !== this.options.issuer ||
      !audiences.includes(this.options.audience) ||
      !Number.isInteger(claims.exp) ||
      (claims.exp as number) <= now - tolerance ||
      (claims.nbf != null && (!Number.isInteger(claims.nbf) || (claims.nbf as number) > now + tolerance)) ||
      !Number.isInteger(claims.iat) ||
      (claims.iat as number) > now + tolerance ||
      (claims.exp as number) - (claims.iat as number) <= 0 ||
      (claims.exp as number) - (claims.iat as number) > this.options.maxTokenTtlSeconds
    ) {
      throw errors.unauthorized('SERVICE_AUTH_INVALID', 'Service token истёк или имеет неверные claims');
    }
    const scopes =
      typeof claims.scope === 'string' ? new Set(claims.scope.split(/\s+/).filter(Boolean)) : new Set<string>();
    return { subject: claims.sub, scopes, claims };
  }
}
