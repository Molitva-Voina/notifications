import { settings } from './config';
import { ContentClient } from './content-client';
import { DeliveryService } from './delivery-service';
import { ServiceJwtVerifier } from './jwks';
import { metrics } from './metrics';
import { prisma } from './prisma';
import { DeliveryRepository } from './repository';
import { OutboundServiceToken } from './service-token';
import { SmtpSender } from './smtp';
import { Vault } from './vault';

export function createDependencies() {
  const repository = new DeliveryRepository(prisma, settings.delivery.queueMaxSize);
  const vault = new Vault(settings.encryption.key);
  const tokens = new OutboundServiceToken();
  const verifier = new ServiceJwtVerifier(settings.auth);
  const content = new ContentClient(settings.content.baseUrl, settings.content.timeoutMs, tokens);
  const smtp = new SmtpSender(settings.smtp);
  const deliveries = new DeliveryService(repository, vault, settings.delivery.retentionDays);
  return { repository, vault, tokens, verifier, content, smtp, deliveries, metrics };
}
