import { randomUUID } from 'node:crypto';
import { errors } from './errors';
import { requestHash } from './canonical';
import { metrics } from './metrics';
import type { DeliveryRepository } from './repository';
import type { DeliveryRequest, DeliveryView } from './types';
import type { Vault } from './vault';

export class DeliveryService {
  constructor(
    private readonly repository: Pick<DeliveryRepository, 'createOrGet' | 'get'>,
    private readonly vault: Vault,
    private readonly retentionDays: number,
  ) {}

  async create(
    request: DeliveryRequest,
    idempotencyKey: string,
    caller: string,
    correlationId: string,
  ): Promise<{ deliveryId: string; status: DeliveryView['status']; created: boolean }> {
    if (request.requestedBy !== caller)
      throw errors.forbidden('REQUESTED_BY_MISMATCH', 'requestedBy должен совпадать с service subject');
    const result = await this.repository.createOrGet({
      idempotencyKey,
      requestHash: requestHash(request),
      requestedBy: request.requestedBy,
      channel: request.channel,
      recipientEncrypted: this.vault.encryptJson(request.recipient),
      templateCode: request.templateCode,
      locale: request.locale,
      variablesEncrypted: this.vault.encryptJson(request.variables),
      correlationId: correlationId || randomUUID(),
      expiresAt: new Date(Date.now() + this.retentionDays * 86_400_000),
    });
    if (!result.hashMatches)
      throw errors.conflict('IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key уже использован с другим телом');
    if (result.created) metrics.accepted.inc({ requested_by: caller });
    return { deliveryId: result.delivery.deliveryId, status: result.delivery.status, created: result.created };
  }

  async status(id: string, caller: string, isAdmin: boolean): Promise<DeliveryView> {
    const delivery = await this.repository.get(id);
    if (!delivery) throw errors.notFound('DELIVERY_NOT_FOUND', 'Доставка не найдена');
    if (!isAdmin && delivery.requestedBy !== caller)
      throw errors.forbidden('DELIVERY_ACCESS_FORBIDDEN', 'Нет доступа к этой доставке');
    return delivery;
  }
}
