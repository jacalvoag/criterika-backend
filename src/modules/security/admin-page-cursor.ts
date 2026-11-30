import { createHmac, timingSafeEqual } from 'node:crypto';

const VERSION = 1;
const MAX_LENGTH = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Opaque, versioned and signed cursor for administrative listings ordered by
 * id. The payload is only the anchor id; the administrator and the filters of
 * the query are covered by the HMAC but never stored in the cursor, so a
 * cursor from another account, or used with other filters, fails exactly like
 * an altered one. Every resource has its own domain, so a cursor never
 * crosses listings. The key is an already configured server secret.
 */
export class AdminPageCursor {
  constructor(
    private readonly secret: Buffer,
    private readonly resource: string,
  ) {
    if (secret.length < 32) throw new Error('Clave de cursor insuficiente.');
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(resource))
      throw new Error('Recurso de cursor inválido.');
  }

  private mac(payload: string, binding: readonly string[]): Buffer {
    return createHmac('sha256', this.secret)
      .update(`criterika:admin-cursor:${this.resource}:v${VERSION}\0`)
      .update(payload)
      .update('\0')
      .update(JSON.stringify(binding))
      .digest();
  }

  /** `binding` is the administrator and every filter that selects the rows. */
  encode(anchorId: string, binding: readonly string[]): string {
    const payload = Buffer.from(
      JSON.stringify({ v: VERSION, t: anchorId }),
    ).toString('base64url');
    return `${payload}.${this.mac(payload, binding).toString('base64url')}`;
  }

  /** Any malformed, altered or foreign cursor is the same failure. */
  decode(
    cursor: string,
    binding: readonly string[],
  ): { ok: true; anchorId: string } | { ok: false } {
    if (
      cursor.length === 0 ||
      cursor.length > MAX_LENGTH ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(cursor)
    )
      return { ok: false };
    const [payload = '', signature = ''] = cursor.split('.');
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
        return { ok: true, anchorId: (value as { t: string }).t };
    } catch {
      // Falls through to the invalid cursor result.
    }
    return { ok: false };
  }
}
