import { PersistenceInvariantError } from '../../database/persistence-values.js';
import {
  exactResourceVersion,
  legalDocumentEtag,
  projectAdminLegalDocument,
} from './admin-legal-view.js';
import type { AdminLegalDocumentSnapshot } from './repositories/legal-document.types.js';

const snapshot = (
  extra: Partial<AdminLegalDocumentSnapshot> = {},
): AdminLegalDocumentSnapshot => ({
  id: '00000000-0000-4000-8000-0000000000a1',
  tipo: 'TERMINOS',
  version: 'Borrador ficticio',
  contenidoMarkdown: '# Título\n\n  Texto con espacios  \n',
  tipoCambio: 'EDITORIAL',
  finalidades: [
    {
      id: 'cuenta_juego',
      descripcion: ' Descripción  libre ',
      necesaria: true,
    },
  ],
  publicadoEn: null,
  sha256: null,
  versionRecurso: 3n,
  requiereAceptacion: true,
  vigente: false,
  ...extra,
});

describe('projectAdminLegalDocument', () => {
  it('devuelve exactamente los campos del contrato, sin banderas internas', () => {
    const view = projectAdminLegalDocument(
      snapshot({ extra: 'privado' } as never),
    );
    expect(Object.keys(view).sort()).toEqual([
      'contenidoMarkdown',
      'finalidades',
      'id',
      'publicadoEn',
      'sha256',
      'tipo',
      'tipoCambio',
      'version',
      'versionRecurso',
    ]);
    expect(Object.keys(view.finalidades[0]).sort()).toEqual([
      'descripcion',
      'id',
      'necesaria',
    ]);
    expect(JSON.stringify(view)).not.toMatch(
      /requiereAceptacion|vigente|privado/,
    );
  });
  it('un borrador conserva publicadoEn y sha256 en null', () => {
    const view = projectAdminLegalDocument(snapshot());
    expect(view.publicadoEn).toBeNull();
    expect(view.sha256).toBeNull();
  });
  it('conserva Markdown y descripciones sin recortar ni normalizar, y el hash tal cual', () => {
    const markdown = '  é 😀 \r\n\ttexto  ';
    const sha = 'a'.repeat(64);
    const view = projectAdminLegalDocument(
      snapshot({
        contenidoMarkdown: markdown,
        sha256: sha,
        finalidades: [
          { id: 'cuenta_juego', descripcion: '😀 é ', necesaria: true },
        ],
      }),
    );
    expect(view.contenidoMarkdown).toBe(markdown);
    expect(view.finalidades[0].descripcion).toBe('😀 é ');
    expect(view.sha256).toBe(sha);
  });
  it('fecha no nula en UTC RFC 3339 con sufijo Z', () => {
    const view = projectAdminLegalDocument(
      snapshot({ publicadoEn: new Date('2026-05-01T12:00:00.123Z') }),
    );
    expect(view.publicadoEn).toBe('2026-05-01T12:00:00.123Z');
  });
  it('una fecha inválida es una inconsistencia interna', () => {
    expect(() =>
      projectAdminLegalDocument(snapshot({ publicadoEn: new Date('x') })),
    ).toThrow(PersistenceInvariantError);
  });
  it('serializa sin bigint y conserva el orden de finalidades', () => {
    const view = projectAdminLegalDocument(
      snapshot({
        finalidades: [
          { id: 'a_uno', descripcion: 'A', necesaria: true },
          { id: 'b_dos', descripcion: 'B', necesaria: true },
        ],
      }),
    );
    expect(() => JSON.stringify(view)).not.toThrow();
    expect(view.finalidades.map((f) => f.id)).toEqual(['a_uno', 'b_dos']);
    expect(view.versionRecurso).toBe(3);
  });
});

describe('exactResourceVersion y ETag', () => {
  it.each([1n, 2n, BigInt(Number.MAX_SAFE_INTEGER)])('%s es exacta', (v) => {
    expect(exactResourceVersion(v)).toBe(Number(v));
  });
  it.each([0n, -1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n, 2n ** 64n])(
    '%s falla de forma controlada',
    (v) => {
      expect(() => exactResourceVersion(v)).toThrow(PersistenceInvariantError);
    },
  );
  it('una versión no representable impide proyectar el documento', () => {
    expect(() =>
      projectAdminLegalDocument(
        snapshot({ versionRecurso: BigInt(Number.MAX_SAFE_INTEGER) + 1n }),
      ),
    ).toThrow(PersistenceInvariantError);
  });
  it('ETag fuerte "v<versión>"', () => {
    expect(legalDocumentEtag(7)).toBe('"v7"');
  });
});
