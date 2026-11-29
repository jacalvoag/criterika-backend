import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  DictionaryFilters,
  DictionaryPosition,
} from './repositories/dictionary-read.repository.js';

const VERSION = 1;
const MAX_LENGTH = 512;
const DOMAIN = 'criterika:dictionary-cursor:v1\0';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a cursor is bound to without carrying it: the player and the effective filters. */
export interface DictionaryCursorBinding {
  accountId: string;
  filters: DictionaryFilters;
}

/** The page size is deliberately not part of the binding. */
function bindingOf(binding: DictionaryCursorBinding): string {
  return JSON.stringify([
    binding.accountId.toLowerCase(),
    binding.filters.q ?? null,
    binding.filters.categoria ?? null,
  ]);
}

/**
 * Opaque, versioned and signed cursor. The payload is only the anchor term;
 * the authenticated account and the normalized filters are covered by the
 * HMAC but never stored in the cursor, so one from another account or another
 * query fails verification. The key is an already configured server secret
 * with a domain prefix of its own.
 */
export class DictionaryCursorProtection {
  constructor(private readonly secret: Buffer) {
    if (secret.length < 32) throw new Error('Clave de cursor insuficiente.');
  }

  private mac(payload: string, binding: DictionaryCursorBinding): Buffer {
    return createHmac('sha256', this.secret)
      .update(DOMAIN)
      .update(payload)
      .update('\0')
      .update(bindingOf(binding))
      .digest();
  }

  encode(position: DictionaryPosition, binding: DictionaryCursorBinding) {
    const payload = Buffer.from(
      JSON.stringify({ v: VERSION, t: position.termId }),
    ).toString('base64url');
    return `${payload}.${this.mac(payload, binding).toString('base64url')}`;
  }

  /** Any malformed, altered or foreign cursor is the same failure. */
  decode(
    cursor: string,
    binding: DictionaryCursorBinding,
  ): { ok: true; position: DictionaryPosition } | { ok: false } {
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
        Object.keys(value).sort().join(',') === 't,v' &&
        (value as { v: unknown }).v === VERSION &&
        typeof (value as { t: unknown }).t === 'string' &&
        UUID.test((value as { t: string }).t)
      )
        return {
          ok: true,
          position: { termId: (value as { t: string }).t },
        };
    } catch {
      // Falls through to the invalid cursor result.
    }
    return { ok: false };
  }
}
