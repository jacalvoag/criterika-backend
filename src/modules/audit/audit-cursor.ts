import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  AuditFilters,
  AuditPosition,
} from './repositories/audit-read.repository.js';

const VERSION = 1;
const MAX_LENGTH = 512;
const DOMAIN = 'criterika:audit-cursor:v1\0';
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a cursor is bound to without carrying it: the requester and the normalized filters. */
export interface AuditCursorBinding {
  accountId: string;
  filters: AuditFilters;
}

function bindingOf(binding: AuditCursorBinding): string {
  const f = binding.filters;
  return JSON.stringify([
    binding.accountId.toLowerCase(),
    f.administradorId ?? null,
    f.accion ?? null,
    f.recursoTipo ?? null,
    f.desde ?? null,
    f.hasta ?? null,
  ]);
}

/**
 * Opaque, versioned and signed cursor. The payload is only the keyset position
 * (microsecond instant and id); the authenticated administrator and the
 * normalized filters are covered by the HMAC but not stored in the cursor, so a
 * cursor from another account or another query fails verification. The key is
 * derived from the existing server secret with a domain prefix.
 */
export class AuditCursorProtection {
  constructor(private readonly secret: Buffer) {
    if (secret.length < 32) throw new Error('Clave de cursor insuficiente.');
  }

  private mac(payload: string, binding: AuditCursorBinding): Buffer {
    return createHmac('sha256', this.secret)
      .update(DOMAIN)
      .update(payload)
      .update('\0')
      .update(bindingOf(binding))
      .digest();
  }

  encode(position: AuditPosition, binding: AuditCursorBinding): string {
    const payload = Buffer.from(
      JSON.stringify({ v: VERSION, t: position.ocurridoEn, i: position.id }),
    ).toString('base64url');
    return `${payload}.${this.mac(payload, binding).toString('base64url')}`;
  }

  /** Any malformed, altered or foreign cursor is the same failure. */
  decode(
    cursor: string,
    binding: AuditCursorBinding,
  ): { ok: true; position: AuditPosition } | { ok: false } {
    if (
      cursor.length === 0 ||
      cursor.length > MAX_LENGTH ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cursor)
    )
      return { ok: false };
    const [payload, signature] = cursor.split('.');
    const given = Buffer.from(signature, 'base64url');
    const expected = this.mac(payload, binding);
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return { ok: false };
    try {
      const value: unknown = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      );
      if (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).sort().join(',') === 'i,t,v' &&
        (value as { v: unknown }).v === VERSION &&
        typeof (value as { t: unknown }).t === 'string' &&
        INSTANT.test((value as { t: string }).t) &&
        typeof (value as { i: unknown }).i === 'string' &&
        UUID.test((value as { i: string }).i)
      )
        return {
          ok: true,
          position: {
            ocurridoEn: (value as { t: string }).t,
            id: (value as { i: string }).i,
          },
        };
    } catch {
      // Falls through to the invalid cursor result.
    }
    return { ok: false };
  }
}
