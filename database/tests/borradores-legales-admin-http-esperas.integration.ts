import { randomUUID } from 'node:crypto';
import type {
  AdminLegalDraftService,
  DraftWriteResult,
} from '../../src/modules/legal/admin-legal-draft.service.js';
import {
  h,
  draft,
  build,
  admin,
  key,
  saved,
  rejected,
  labelLockSql,
  snapshot,
  count,
  stored,
  holdLock,
} from './helpers/legal-drafts-admin.fixture.js';

beforeAll(() => h.prepare());
beforeEach(async () => {
  await h.reset();
});
afterAll(() => h.close());

afterEach(async () => {
  const client = await h.operator.connect();
  try {
    await client.query('SET ROLE criterika_owner');
    await client.query(
      'DROP TRIGGER IF EXISTS zz_fallo_auditoria ON criterika.eventos_auditoria',
    );
    await client.query(
      'DROP FUNCTION IF EXISTS criterika.zz_fallo_auditoria()',
    );
  } finally {
    client.release();
  }
});

describe('esperas reales y sesión vencida', () => {
  type Scenario = {
    name: string;
    prepare: (a: Awaited<ReturnType<typeof admin>>['admin']) => Promise<{
      lockSql: string;
      lockParams: unknown[];
      start: (s: AdminLegalDraftService) => Promise<DraftWriteResult>;
    }>;
  };
  const scenarios: Scenario[] = [
    {
      name: 'bloqueo de la etiqueta (creación)',
      prepare: async (a) => ({
        lockSql: labelLockSql('AVISO_PRIVACIDAD', 'borrador-1'),
        lockParams: [],
        start: (s) =>
          s.create(a, { draft: draft(), key: key(), requestId: randomUUID() }),
      }),
    },
    {
      name: 'fila del documento (reemplazo)',
      prepare: async (a) => {
        const doc = saved(
          await build().create(a, {
            draft: draft(),
            key: key(),
            requestId: randomUUID(),
          }),
        ).document;
        return {
          lockSql:
            'SELECT id FROM criterika.versiones_documentos_legales WHERE id=$1 FOR UPDATE',
          lockParams: [doc.id],
          start: (s) =>
            s.replace(a, {
              id: doc.id,
              draft: draft({ contenidoMarkdown: `Nuevo ${'n'.repeat(60)}` }),
              expectedVersion: 1n,
              key: key(),
              requestId: randomUUID(),
            }),
        };
      },
    },
    {
      name: 'etiqueta de destino en un reemplazo',
      prepare: async (a) => {
        const doc = saved(
          await build().create(a, {
            draft: draft(),
            key: key(),
            requestId: randomUUID(),
          }),
        ).document;
        return {
          lockSql: labelLockSql('AVISO_PRIVACIDAD', 'destino-2'),
          lockParams: [],
          start: (s) =>
            s.replace(a, {
              id: doc.id,
              draft: draft({ version: 'destino-2' }),
              expectedVersion: 1n,
              key: key(),
              requestId: randomUUID(),
            }),
        };
      },
    },
    {
      name: 'reclamo de la clave (replay)',
      prepare: async (a) => {
        const k = key();
        saved(
          await build().create(a, {
            draft: draft(),
            key: k,
            requestId: randomUUID(),
          }),
        );
        const control = (
          await h.operator.query(
            'SELECT id FROM criterika.controles_idempotencia LIMIT 1',
          )
        ).rows[0].id as string;
        return {
          lockSql:
            'SELECT id FROM criterika.controles_idempotencia WHERE id=$1 FOR UPDATE',
          lockParams: [control],
          start: (s) =>
            s.create(a, { draft: draft(), key: k, requestId: randomUUID() }),
        };
      },
    },
  ];

  it.each(scenarios)(
    'vencimiento durante la espera: $name responde 401 y revierte todo',
    async ({ prepare }) => {
      const { admin: a, issued } = await admin();
      const plan = await prepare(a);
      let current = new Date();
      const s = build({ clock: () => current });
      const before = await snapshot();
      await holdLock(
        plan.lockSql,
        plan.lockParams,
        async (blocker, pending) => {
          current = new Date(issued.sessionExpiresAt.getTime() + 1000);
          await blocker.query('COMMIT');
          expect(await pending()).toEqual(rejected('AUTHENTICATION_REQUIRED'));
        },
        () => plan.start(s),
      );
      expect(await snapshot()).toEqual(before);
    },
  );

  it.each(scenarios)(
    'control positivo: $name con reloj vigente se completa',
    async ({ prepare }) => {
      const { admin: a } = await admin();
      const plan = await prepare(a);
      const s = build();
      await holdLock(
        plan.lockSql,
        plan.lockParams,
        async (blocker, pending) => {
          await blocker.query('COMMIT');
          expect((await pending()) as { kind: string }).toMatchObject({
            kind: 'saved',
          });
        },
        () => plan.start(s),
      );
    },
  );
});

describe('atomicidad ante fallos', () => {
  const failAudit = async () => {
    const client = await h.operator.connect();
    try {
      await client.query('SET ROLE criterika_owner');
      await client.query(
        "CREATE FUNCTION criterika.zz_fallo_auditoria() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fallo de auditoría de prueba'; END $$",
      );
      await client.query(
        'CREATE TRIGGER zz_fallo_auditoria BEFORE INSERT ON criterika.eventos_auditoria FOR EACH ROW EXECUTE FUNCTION criterika.zz_fallo_auditoria()',
      );
    } finally {
      client.release();
    }
  };

  it('un fallo de auditoría revierte documento, finalidades, versión y clave en una creación', async () => {
    const { admin: a } = await admin();
    const before = await snapshot();
    await failAudit();
    await expect(
      build().create(a, {
        draft: draft(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).rejects.toThrow('fallo de auditoría de prueba');
    await h.operator.query(
      'DROP TRIGGER zz_fallo_auditoria ON criterika.eventos_auditoria',
    );
    expect(await snapshot()).toEqual(before);
  });

  it('un fallo de auditoría en un reemplazo conserva versión, contenido y finalidades anteriores', async () => {
    const { admin: a } = await admin();
    const doc = saved(
      await build().create(a, {
        draft: draft(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    const before = await snapshot();
    await failAudit();
    await expect(
      build().replace(a, {
        id: doc.id,
        draft: draft({
          contenidoMarkdown: `Perdido ${'p'.repeat(60)}`,
          finalidades: [{ id: 'ayuda', descripcion: 'Otra', necesaria: true }],
        }),
        expectedVersion: 1n,
        key: key(),
        requestId: randomUUID(),
      }),
    ).rejects.toThrow('fallo de auditoría de prueba');
    await h.operator.query(
      'DROP TRIGGER zz_fallo_auditoria ON criterika.eventos_auditoria',
    );
    expect(await snapshot()).toEqual(before);
    expect((await stored(doc.id)).versionRecurso).toBe(1n);
  });

  it('un fallo posterior a la escritura SQL (antes de confirmar la clave o tras guardar) revierte todo', async () => {
    const { admin: a } = await admin();
    const before = await snapshot();
    let writes = 0;
    const afterWrite = build({
      afterPersist: async () => {
        writes = (await count('documento_finalidades')) + 1;
        throw new Error('fallo tras escribir');
      },
    });
    await expect(
      afterWrite.create(a, {
        draft: draft(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).rejects.toThrow('fallo tras escribir');
    expect(writes).toBeGreaterThan(0);
    const beforeConfirm = build({
      beforeConfirm: async () => {
        throw new Error('fallo antes de confirmar');
      },
    });
    await expect(
      beforeConfirm.create(a, {
        draft: draft(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).rejects.toThrow('fallo antes de confirmar');
    expect(await snapshot()).toEqual(before);
  });

  it('los errores internos no se confunden con errores del cliente', async () => {
    const { admin: a } = await admin();
    const bad = { ...draft(), tipo: 'OTRO' } as never;
    await expect(
      build().create(a, { draft: bad, key: key(), requestId: randomUUID() }),
    ).rejects.toThrow();
  });
});
