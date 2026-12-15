import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';

export class NotificationMetrics {
  readonly registry = new Registry();
  readonly active = new Gauge({
    name: 'notifications_worker_active',
    help: 'Deliveries currently processing.',
    registers: [this.registry],
  });
  readonly progress = new Gauge({
    name: 'notifications_worker_progress_timestamp_seconds',
    help: 'Last completed delivery or successful idle poll.',
    registers: [this.registry],
  });
  readonly accepted = new Counter({
    name: 'notifications_deliveries_accepted_total',
    help: 'Accepted delivery commands.',
    labelNames: ['requested_by'] as const,
    registers: [this.registry],
  });
  readonly outcomes = new Counter({
    name: 'notifications_delivery_outcomes_total',
    help: 'Delivery state transitions.',
    labelNames: ['status'] as const,
    registers: [this.registry],
  });
  readonly endToEnd = new Histogram({
    name: 'notifications_delivery_duration_seconds',
    help: 'Time from acceptance to successful delivery.',
    buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 300, 1800, 3600],
    registers: [this.registry],
  });
  readonly queueCapacity = new Gauge({
    name: 'notifications_queue_capacity',
    help: 'Maximum active deliveries accepted by this service.',
    registers: [this.registry],
  });
  readonly queueSize = new Gauge({
    name: 'notifications_queue_size',
    help: 'Number of active queued deliveries.',
    registers: [this.registry],
  });
  readonly oldestPending = new Gauge({
    name: 'notifications_oldest_pending_age_seconds',
    help: 'Age of the oldest pending delivery.',
    registers: [this.registry],
  });
  readonly smtpLatency = new Histogram({
    name: 'notifications_smtp_latency_seconds',
    help: 'SMTP send latency.',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
    registers: [this.registry],
  });
  readonly smtpErrors = new Counter({
    name: 'notifications_smtp_errors_total',
    help: 'SMTP failures grouped by safe class.',
    labelNames: ['error_class'] as const,
    registers: [this.registry],
  });
  readonly smtpAvailable = new Gauge({
    name: 'notifications_smtp_available',
    help: 'Whether the most recent SMTP operation succeeded.',
    registers: [this.registry],
  });
  readonly renderErrors = new Counter({
    name: 'notifications_render_errors_total',
    help: 'Content template render failures grouped by safe class.',
    labelNames: ['error_class'] as const,
    registers: [this.registry],
  });
  readonly recovered = new Counter({
    name: 'notifications_recovered_stale_deliveries_total',
    help: 'Stale processing deliveries returned to the queue.',
    registers: [this.registry],
  });
  readonly authFailures = new Counter({
    name: 'notifications_service_auth_failures_total',
    help: 'Rejected service authentication attempts.',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry, prefix: 'notifications_' });
    this.smtpAvailable.set(0);
  }
}

export const metrics = new NotificationMetrics();
