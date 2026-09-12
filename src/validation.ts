import { errors } from './errors';
import type { DeliveryRequest } from './types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
const TEMPLATE_CODE = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const LOCALE = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;
const REQUESTED_BY = /^[a-z][a-z0-9-]{0,63}$/;

const exactKeys = (value: Record<string, unknown>, allowed: string[]): void => {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw errors.badRequest('REQUEST_FIELD_UNKNOWN', `Неизвестное поле: ${unknown}`);
};

function validateVariableValue(value: unknown, depth = 0): void {
  if (depth > 5) throw errors.badRequest('VARIABLES_TOO_DEEP', 'Слишком глубокая структура variables');
  if (value == null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw errors.badRequest('VARIABLES_INVALID', 'Некорректное число в variables');
    return;
  }
  if (typeof value === 'string') {
    if (value.length > 4_096) throw errors.badRequest('VARIABLE_STRING_TOO_LONG', 'Строка variables слишком длинная');
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 100) throw errors.badRequest('VARIABLE_ARRAY_TOO_LARGE', 'Массив variables слишком велик');
    value.forEach((item) => validateVariableValue(item, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object);
    if (keys.length > 100) throw errors.badRequest('VARIABLE_OBJECT_TOO_LARGE', 'Слишком много полей variables');
    for (const key of keys) {
      if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,79}$/.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) {
        throw errors.badRequest('VARIABLE_NAME_INVALID', 'Некорректное имя переменной');
      }
      validateVariableValue(object[key], depth + 1);
    }
    return;
  }
  throw errors.badRequest('VARIABLES_INVALID', 'Недопустимое значение в variables');
}

export function validateIdempotencyKey(value: string | undefined): string {
  if (!value || !UUID.test(value))
    throw errors.badRequest('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key должен быть UUID');
  return value.toLowerCase();
}

export function validateDeliveryId(value: string): string {
  if (!UUID.test(value)) throw errors.badRequest('DELIVERY_ID_INVALID', 'Некорректный deliveryId');
  return value.toLowerCase();
}

export function validateDeliveryRequest(input: unknown, maxVariablesBytes: number): DeliveryRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw errors.badRequest('REQUEST_INVALID', 'Тело запроса должно быть объектом');
  const body = input as Record<string, unknown>;
  exactKeys(body, ['channel', 'recipient', 'templateCode', 'locale', 'variables', 'requestedBy']);
  if (body.channel !== 'email') throw errors.badRequest('CHANNEL_UNSUPPORTED', 'Поддерживается только channel=email');
  if (!body.recipient || typeof body.recipient !== 'object' || Array.isArray(body.recipient))
    throw errors.badRequest('RECIPIENT_INVALID', 'recipient должен быть объектом');
  const recipient = body.recipient as Record<string, unknown>;
  exactKeys(recipient, ['email']);
  if (typeof recipient.email !== 'string' || recipient.email.length > 254 || !EMAIL.test(recipient.email))
    throw errors.badRequest('RECIPIENT_EMAIL_INVALID', 'Некорректный email получателя');
  if (typeof body.templateCode !== 'string' || body.templateCode.length > 120 || !TEMPLATE_CODE.test(body.templateCode))
    throw errors.badRequest('TEMPLATE_CODE_INVALID', 'Некорректный templateCode');
  if (typeof body.locale !== 'string' || body.locale.length > 16 || !LOCALE.test(body.locale))
    throw errors.badRequest('LOCALE_INVALID', 'Некорректная locale');
  if (typeof body.requestedBy !== 'string' || !REQUESTED_BY.test(body.requestedBy))
    throw errors.badRequest('REQUESTED_BY_INVALID', 'Некорректный requestedBy');
  if (!body.variables || typeof body.variables !== 'object' || Array.isArray(body.variables))
    throw errors.badRequest('VARIABLES_INVALID', 'variables должен быть объектом');
  validateVariableValue(body.variables);
  if (Buffer.byteLength(JSON.stringify(body.variables), 'utf8') > maxVariablesBytes)
    throw errors.tooLarge('VARIABLES_TOO_LARGE', 'Превышен допустимый размер variables');

  return {
    channel: 'email',
    recipient: { email: recipient.email.trim().toLowerCase() },
    templateCode: body.templateCode,
    locale: body.locale,
    variables: body.variables as Record<string, unknown>,
    requestedBy: body.requestedBy,
  };
}
