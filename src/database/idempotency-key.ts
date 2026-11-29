import { randomBytes } from 'node:crypto';

/** RFC 9562 UUIDv7: server/client timestamp plus 74 cryptographically random bits. */
export function createIdempotencyKey(at = Date.now()): string {
  if (!Number.isSafeInteger(at) || at < 0 || at >= 2 ** 48)
    throw new RangeError('Instante de idempotencia inválido.');
  const bytes = randomBytes(16);
  bytes.writeUIntBE(at, 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
