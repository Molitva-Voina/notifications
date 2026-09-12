import { createPrivateKey, createPublicKey, randomUUID, sign, type JsonWebKey } from 'node:crypto';
import { settings } from './config';

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export class OutboundServiceToken {
  private cached?: { token: string; expiresAt: number; scope: string };

  get(scopes: string[]): string {
    const scope = [...new Set(scopes)].sort().join(' ');
    const now = Math.floor(Date.now() / 1_000);
    if (this.cached?.scope === scope && this.cached.expiresAt > now + 15) return this.cached.token;
    if (!settings.outboundAuth.privateKey || !settings.outboundAuth.keyId) {
      if (settings.api.nodeEnv !== 'production') return settings.outboundAuth.developmentToken;
      throw new Error('Outbound service JWT is not configured');
    }
    const header = encode({ alg: 'RS256', typ: 'JWT', kid: settings.outboundAuth.keyId });
    const claims = encode({
      iss: settings.outboundAuth.issuer,
      sub: settings.outboundAuth.subject,
      aud: settings.outboundAuth.audience,
      iat: now,
      nbf: now - 1,
      exp: now + settings.outboundAuth.ttlSeconds,
      jti: randomUUID(),
      scope,
    });
    const input = `${header}.${claims}`;
    const signature = sign(
      'RSA-SHA256',
      Buffer.from(input),
      createPrivateKey(settings.outboundAuth.privateKey),
    ).toString('base64url');
    const token = `${input}.${signature}`;
    this.cached = { token, expiresAt: now + settings.outboundAuth.ttlSeconds, scope };
    return token;
  }

  jwks(): { keys: JsonWebKey[] } | null {
    if (!settings.outboundAuth.privateKey || !settings.outboundAuth.keyId) return null;
    const key = createPublicKey(createPrivateKey(settings.outboundAuth.privateKey)).export({ format: 'jwk' });
    return { keys: [{ ...key, kid: settings.outboundAuth.keyId, use: 'sig', alg: 'RS256' }] };
  }
}
