export type DeliveryState = 'pending' | 'processing' | 'delivered' | 'retrying' | 'dead' | 'cancelled';

export interface DeliveryRequest {
  channel: 'email';
  recipient: { email: string };
  templateCode: string;
  locale: string;
  variables: Record<string, unknown>;
  requestedBy: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface DeliveryView {
  deliveryId: string;
  status: DeliveryState;
  attemptCount: number;
  nextAttemptAt: Date | null;
  lastErrorCode: string | null;
  deliveredAt: Date | null;
  createdAt: Date;
  requestedBy: string;
}

export interface AuthenticatedService {
  subject: string;
  scopes: Set<string>;
  claims: Record<string, unknown>;
}

export class DeliveryFailure extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly smtpResponseCode?: number,
  ) {
    super(code);
    this.name = 'DeliveryFailure';
  }
}
