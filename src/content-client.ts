import { sha256 } from './canonical';
import { DeliveryFailure, type RenderedEmail } from './types';
import type { OutboundServiceToken } from './service-token';

export class ContentClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly tokens: OutboundServiceToken,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async render(
    templateCode: string,
    locale: string,
    variables: Record<string, unknown>,
    correlationId: string,
  ): Promise<{ rendered: RenderedEmail; version: string }> {
    let response: Response;
    try {
      response = await this.fetcher(
        `${this.baseUrl.replace(/\/+$/, '')}/internal/v1/notification-templates/${encodeURIComponent(templateCode)}/render`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.tokens.get(['content:notification-template:render'])}`,
            'x-correlation-id': correlationId,
          },
          body: JSON.stringify({ locale, variables }),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch {
      throw new DeliveryFailure('CONTENT_UNAVAILABLE', true);
    }
    if (!response.ok) {
      if ([400, 404, 409, 422].includes(response.status)) throw new DeliveryFailure('TEMPLATE_RENDER_REJECTED', false);
      if ([401, 403].includes(response.status)) throw new DeliveryFailure('CONTENT_AUTH_FAILED', false);
      throw new DeliveryFailure('CONTENT_UNAVAILABLE', true);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new DeliveryFailure('CONTENT_RESPONSE_INVALID', true);
    }
    const data = (payload as { data?: unknown })?.data as Record<string, unknown> | undefined;
    const subject = data?.subject;
    const html = data?.bodyHtml ?? data?.html;
    const text = data?.bodyText ?? data?.text;
    if (
      typeof subject !== 'string' ||
      !subject.trim() ||
      subject.length > 300 ||
      /[\r\n]/.test(subject) ||
      typeof html !== 'string' ||
      !html.trim() ||
      Buffer.byteLength(html, 'utf8') > 1_048_576 ||
      typeof text !== 'string' ||
      !text.trim() ||
      Buffer.byteLength(text, 'utf8') > 1_048_576
    ) {
      throw new DeliveryFailure('TEMPLATE_CONTENT_INVALID', false);
    }
    const rendered = { subject, html, text };
    const suppliedVersion = data?.templateVersion ?? data?.version;
    const version =
      typeof suppliedVersion === 'string' && suppliedVersion.length <= 80
        ? suppliedVersion
        : `sha256:${sha256(JSON.stringify(rendered))}`;
    return { rendered, version };
  }
}
