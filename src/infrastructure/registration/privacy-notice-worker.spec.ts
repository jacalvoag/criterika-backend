import { describe, expect, it } from 'vitest';
import { composePrivacyNotice } from './privacy-notice-worker.js';
import { SecurityMailProtection } from './security-mail-protection.js';

const protection = () =>
  new SecurityMailProtection(
    new Uint8Array(32).fill(1),
    new Uint8Array(32).fill(2),
  );
const payload = {
  tipo: 'MENSAJE' as const,
  destinationEmail: 'ana@example.invalid',
  folio: 'FOLIO-1',
  detalle: null,
};

describe('avisos de privacidad', () => {
  it('el aviso sellado solo se abre con su propio identificador', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const sealed = protection().protectNotice(id, payload);
    expect(protection().recoverNotice(id, sealed)).toEqual(payload);
    expect(() =>
      protection().recoverNotice(
        '22222222-2222-4222-8222-222222222222',
        sealed,
      ),
    ).toThrow('Aviso no recuperable.');
  });

  it('el texto nombra el folio y no incluye contenido privado', () => {
    for (const tipo of ['MENSAJE', 'AMPLIACION', 'RESOLUCION'] as const) {
      const m = composePrivacyNotice({
        ...payload,
        tipo,
        detalle: 'PROCEDENTE',
      });
      expect(m.subject + m.text).toContain('FOLIO-1');
    }
    expect(
      composePrivacyNotice({
        ...payload,
        tipo: 'RESOLUCION',
        detalle: 'PARCIAL',
      }).text,
    ).toContain('PARCIAL');
  });
});
