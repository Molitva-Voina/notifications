import nodemailer, { type Transporter } from 'nodemailer';
import { DeliveryFailure, type RenderedEmail } from './types';

interface SmtpError extends Error {
  code?: string;
  responseCode?: number;
}

export class SmtpSender {
  private readonly transporter: Transporter;

  constructor(
    private readonly options: {
      host: string;
      port: number;
      secure: boolean;
      requireTls: boolean;
      username: string;
      password: string;
      fromAddress: string;
      fromName: string;
      replyTo?: string;
      connectionTimeoutMs: number;
      socketTimeoutMs: number;
    },
  ) {
    this.transporter = nodemailer.createTransport({
      host: options.host,
      port: options.port,
      secure: options.secure,
      requireTLS: options.requireTls,
      auth: options.username ? { user: options.username, pass: options.password } : undefined,
      connectionTimeout: options.connectionTimeoutMs,
      socketTimeout: options.socketTimeoutMs,
      tls: { rejectUnauthorized: true },
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  async send(email: string, rendered: RenderedEmail, correlationId: string): Promise<void> {
    try {
      await this.transporter.sendMail({
        from: { address: this.options.fromAddress, name: this.options.fromName },
        to: email,
        replyTo: this.options.replyTo,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        headers: { 'X-Correlation-Id': correlationId },
      });
    } catch (caught) {
      const error = caught as SmtpError;
      const responseCode = Number.isInteger(error.responseCode) ? error.responseCode : undefined;
      if (responseCode && responseCode >= 500) throw new DeliveryFailure('SMTP_PERMANENT', false, responseCode);
      if (responseCode && responseCode >= 400) throw new DeliveryFailure('SMTP_TEMPORARY', true, responseCode);
      if (['EAUTH', 'EENVELOPE', 'EMESSAGE'].includes(error.code ?? ''))
        throw new DeliveryFailure('SMTP_CONFIGURATION', false, responseCode);
      throw new DeliveryFailure('SMTP_UNAVAILABLE', true, responseCode);
    }
  }

  close(): void {
    this.transporter.close();
  }
}
