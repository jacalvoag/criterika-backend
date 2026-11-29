import { randomUUID } from 'node:crypto';
import {
  h,
  ADMIN_ID,
  TERMS_ID,
  PRIVACY_ID,
  publication,
  UNICODE,
  draft,
  terms,
  build,
  admin,
  key,
  saved,
  rejected,
  snapshot,
  audit,
  count,
  stored,
} from './helpers/legal-drafts-admin.fixture.js';

beforeAll(() => h.prepare());
beforeEach(async () => {
  await h.reset();
});
afterAll(() => h.close());

describe('creación y reemplazo con PostgreSQL', () => {
  it('crea un aviso con finalidades, versión 1, auditoría del actor y del requestId, sin publicar ni aceptar', async () => {
    const { admin: a } = await admin();
    const requestId = randomUUID();
    const before = {
      vigentes: (
        await h.operator.query(
          'SELECT id,es_vigente,version_recurso FROM criterika.versiones_documentos_legales ORDER BY id',
        )
      ).rows,
      acceptances: await count('aceptaciones_legales'),
    };
    const r = saved(
      await build().create(a, { draft: draft(), key: key(), requestId }),
    );
    expect(r).toMatchObject({ status: 201, replayed: false });
    expect(r.document).toMatchObject({
      tipo: 'AVISO_PRIVACIDAD',
      version: 'borrador-1',
      contenidoMarkdown: UNICODE,
      tipoCambio: 'CONTRACTUAL',
      publicadoEn: null,
      sha256: null,
      versionRecurso: 1,
    });
    expect(r.document.finalidades).toEqual([
      { id: 'analitica_basica', descripcion: 'Beta ficticia', necesaria: true },
      { id: 'ayuda', descripcion: '  Descripción  Ñ 😀  ', necesaria: true },
    ]);
    const row = await stored(r.document.id);
    expect(row).toMatchObject({ vigente: false, requiereAceptacion: true });
    expect(row.contenidoMarkdown).toBe(UNICODE);
    const events = await audit(requestId);
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(e.actor_tipo).toBe('ADMINISTRADOR');
      expect(e.administrador_id).toBe(ADMIN_ID);
    }
    expect(new Set(events.map((e) => e.recurso_tipo))).toEqual(
      new Set([
        'versiones_documentos_legales',
        'finalidades',
        'documento_finalidades',
      ]),
    );
    expect(
      (
        await h.operator.query(
          'SELECT id,es_vigente,version_recurso FROM criterika.versiones_documentos_legales WHERE id=ANY($1) ORDER BY id',
          [[TERMS_ID, PRIVACY_ID]],
        )
      ).rows,
    ).toEqual(
      before.vigentes.filter((v) => [TERMS_ID, PRIVACY_ID].includes(v.id)),
    );
    expect(await count('aceptaciones_legales')).toBe(before.acceptances);
    expect(await count('controles_idempotencia')).toBe(1);
  });

  it('crea términos sin finalidades', async () => {
    const { admin: a } = await admin();
    const r = saved(
      await build().create(a, {
        draft: terms(),
        key: key(),
        requestId: randomUUID(),
      }),
    );
    expect(r.document.finalidades).toEqual([]);
    expect(r.document.tipo).toBe('TERMINOS');
  });

  it('reemplaza por completo: contenido, tipo de cambio y finalidades; versión 2 y auditoría', async () => {
    const { admin: a } = await admin();
    const s = build();
    const created = saved(
      await s.create(a, {
        draft: draft(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    const requestId = randomUUID();
    const next = draft({
      version: 'borrador-2',
      contenidoMarkdown: `Reemplazo ficticio ${'y'.repeat(60)}\r\n`,
      tipoCambio: 'NUEVA_FINALIDAD',
      finalidades: [
        {
          id: 'ayuda',
          descripcion: 'Otra descripción presentada',
          necesaria: true,
        },
        {
          id: 'nueva_finalidad',
          descripcion: 'Finalidad nueva',
          necesaria: true,
        },
      ],
    });
    const r = saved(
      await s.replace(a, {
        id: created.id,
        draft: next,
        expectedVersion: 1n,
        key: key(),
        requestId,
      }),
    );
    expect(r).toMatchObject({ status: 200, replayed: false });
    expect(r.document).toMatchObject({
      id: created.id,
      version: 'borrador-2',
      contenidoMarkdown: next.contenidoMarkdown,
      tipoCambio: 'NUEVA_FINALIDAD',
      versionRecurso: 2,
      publicadoEn: null,
      sha256: null,
    });
    expect(r.document.finalidades.map((p) => p.id)).toEqual([
      'ayuda',
      'nueva_finalidad',
    ]);
    expect((await stored(created.id)).requiereAceptacion).toBe(true);
    const events = await audit(requestId);
    expect(events.every((e) => e.administrador_id === ADMIN_ID)).toBe(true);
    expect(events.map((e) => e.recurso_tipo)).toContain(
      'versiones_documentos_legales',
    );
  });

  it('un código estable no se redefine al editar su descripción presentada en otro documento', async () => {
    const { admin: a } = await admin();
    const s = build();
    await s.create(a, { draft: draft(), key: key(), requestId: randomUUID() });
    const base = async () =>
      (
        await h.operator.query(
          "SELECT descripcion_base FROM criterika.finalidades WHERE codigo='ayuda'",
        )
      ).rows[0].descripcion_base as string;
    const original = await base();
    const other = saved(
      await s.create(a, {
        draft: draft({
          version: 'borrador-otro',
          finalidades: [
            {
              id: 'ayuda',
              descripcion: 'Descripción distinta',
              necesaria: true,
            },
          ],
        }),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    expect(other.finalidades[0]!.descripcion).toBe('Descripción distinta');
    expect(await base()).toBe(original);
  });

  it('etiqueta duplicada y documento publicado: 409 sin efectos; precondición evaluada primero', async () => {
    const { admin: a } = await admin();
    const s = build();
    const first = saved(
      await s.create(a, {
        draft: terms(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    const second = saved(
      await s.create(a, {
        draft: terms({ version: 'terminos-2' }),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    let before = await snapshot();
    expect(
      await s.create(a, {
        draft: terms(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).toEqual(rejected('STATE_CONFLICT'));
    expect(
      await s.replace(a, {
        id: second.id,
        draft: terms({ version: 'terminos-1' }),
        expectedVersion: 1n,
        key: key(),
        requestId: randomUUID(),
      }),
    ).toEqual(rejected('STATE_CONFLICT'));
    expect(await snapshot()).toEqual(before);
    // Publicado de fixture: con la versión correcta es 409; con otra, 412.
    before = await snapshot();
    const publishedVersion = (await stored(TERMS_ID)).versionRecurso;
    expect(
      await s.replace(a, {
        id: TERMS_ID,
        draft: terms({ version: 'otra' }),
        expectedVersion: publishedVersion,
        key: key(),
        requestId: randomUUID(),
      }),
    ).toEqual(rejected('STATE_CONFLICT'));
    expect(
      await s.replace(a, {
        id: TERMS_ID,
        draft: terms({ version: 'otra' }),
        expectedVersion: publishedVersion + 7n,
        key: key(),
        requestId: randomUUID(),
      }),
    ).toEqual(rejected('VERSION_CONFLICT'));
    expect(await snapshot()).toEqual(before);
    expect(first.id).not.toBe(second.id);
  });

  it('inexistente: 404; versión desfasada u enorme: 412 sin error SQL; enorme y documento inexistente: 404', async () => {
    const { admin: a } = await admin();
    const s = build();
    const doc = saved(
      await s.create(a, {
        draft: terms(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    const before = await snapshot();
    const replace = (id: string, expectedVersion: bigint) =>
      s.replace(a, {
        id,
        draft: terms({ version: 'terminos-9' }),
        expectedVersion,
        key: key(),
        requestId: randomUUID(),
      });
    expect(await replace(randomUUID(), 1n)).toEqual(
      rejected('RESOURCE_NOT_FOUND'),
    );
    expect(await replace(doc.id, 2n)).toEqual(rejected('VERSION_CONFLICT'));
    for (const huge of [
      9007199254740992n,
      9223372036854775807n,
      9223372036854775808n,
      99999999999999999999999999n,
    ])
      expect(await replace(doc.id, huge)).toEqual(rejected('VERSION_CONFLICT'));
    expect(await replace(randomUUID(), 99999999999999999999999999n)).toEqual(
      rejected('RESOURCE_NOT_FOUND'),
    );
    expect(await snapshot()).toEqual(before);
  });

  it('sesión revocada o cuenta deshabilitada antes de escribir: 401 sin efectos', async () => {
    const first = await admin();
    const second = await admin('00000000-0000-4000-8000-000000000002');
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [first.issued.sessionId],
      ],
      [
        "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
        ['00000000-0000-4000-8000-000000000002'],
      ],
    ]);
    const before = await snapshot();
    for (const who of [first.admin, second.admin])
      expect(
        await build().create(who, {
          draft: terms(),
          key: key(),
          requestId: randomUUID(),
        }),
      ).toEqual(rejected('AUTHENTICATION_REQUIRED'));
    expect(await snapshot()).toEqual(before);
  });
});

describe('idempotencia', () => {
  it('replay devuelve la respuesta original con su estado aunque el documento cambió después; sin escribir ni auditar', async () => {
    const { admin: a } = await admin();
    const s = build();
    const k = key();
    const original = saved(
      await s.create(a, { draft: draft(), key: k, requestId: randomUUID() }),
    );
    const edited = saved(
      await s.replace(a, {
        id: original.document.id,
        draft: draft({
          contenidoMarkdown: `Editado después ${'z'.repeat(50)}`,
        }),
        expectedVersion: 1n,
        key: key(),
        requestId: randomUUID(),
      }),
    );
    expect(edited.document.versionRecurso).toBe(2);
    const before = await snapshot();
    const replay = saved(
      await s.create(a, { draft: draft(), key: k, requestId: randomUUID() }),
    );
    expect(replay).toEqual({ ...original, replayed: true });
    expect(replay.document.versionRecurso).toBe(1);
    expect(await snapshot()).toEqual(before);
  });

  it('replay de PUT conserva el If-Match original aunque la versión actual sea otra o el documento ya se publicó', async () => {
    const { admin: a } = await admin();
    const s = build();
    const created = saved(
      await s.create(a, {
        draft: terms(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    const k = key();
    const body = terms({
      contenidoMarkdown: `Primer reemplazo ${'a'.repeat(50)}`,
    });
    const first = saved(
      await s.replace(a, {
        id: created.id,
        draft: body,
        expectedVersion: 1n,
        key: k,
        requestId: randomUUID(),
      }),
    );
    saved(
      await s.replace(a, {
        id: created.id,
        draft: terms({ contenidoMarkdown: `Segundo ${'b'.repeat(50)}` }),
        expectedVersion: 2n,
        key: key(),
        requestId: randomUUID(),
      }),
    );
    await h.runner.run(
      {
        tipo: 'ADMINISTRADOR',
        actorId: ADMIN_ID,
        requestId: randomUUID(),
        motivo: 'Publicación ficticia de prueba.',
      },
      (tx) => publication.publish(tx, created.id, 3n, true, () => new Date()),
    );
    expect((await stored(created.id)).publicadoEn).not.toBeNull();
    const before = await snapshot();
    const replay = saved(
      await s.replace(a, {
        id: created.id,
        draft: body,
        expectedVersion: 1n,
        key: k,
        requestId: randomUUID(),
      }),
    );
    expect(replay).toEqual({ ...first, replayed: true });
    expect(replay.document.versionRecurso).toBe(2);
    expect(replay.document.publicadoEn).toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  it('misma clave con otro cuerpo o con otro If-Match: IDEMPOTENCY_KEY_REUSED sin efectos', async () => {
    const { admin: a } = await admin();
    const s = build();
    const k = key();
    saved(
      await s.create(a, { draft: terms(), key: k, requestId: randomUUID() }),
    );
    const doc = (
      await h.operator.query(
        "SELECT id FROM criterika.versiones_documentos_legales WHERE etiqueta_version='terminos-1'",
      )
    ).rows[0].id as string;
    const kp = key();
    saved(
      await s.replace(a, {
        id: doc,
        draft: terms({ contenidoMarkdown: `Reemplazo ${'c'.repeat(60)}` }),
        expectedVersion: 1n,
        key: kp,
        requestId: randomUUID(),
      }),
    );
    const before = await snapshot();
    expect(
      await s.create(a, {
        draft: terms({ contenidoMarkdown: `${UNICODE}!` }),
        key: k,
        requestId: randomUUID(),
      }),
    ).toEqual(rejected('IDEMPOTENCY_KEY_REUSED'));
    expect(
      await s.replace(a, {
        id: doc,
        draft: terms({ contenidoMarkdown: `Reemplazo ${'c'.repeat(60)}` }),
        expectedVersion: 5n,
        key: kp,
        requestId: randomUUID(),
      }),
    ).toEqual(rejected('IDEMPOTENCY_KEY_REUSED'));
    expect(await snapshot()).toEqual(before);
  });

  it('replay exige sesión vigente: revocada, devuelve 401', async () => {
    const { admin: a, issued } = await admin();
    const s = build();
    const k = key();
    saved(
      await s.create(a, { draft: terms(), key: k, requestId: randomUUID() }),
    );
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [issued.sessionId],
      ],
    ]);
    expect(
      await s.create(a, { draft: terms(), key: k, requestId: randomUUID() }),
    ).toEqual(rejected('AUTHENTICATION_REQUIRED'));
  });

  it('la clave de otra sesión del mismo administrador es otro ámbito', async () => {
    const one = await admin();
    const two = await admin();
    const s = build();
    const k = key();
    saved(
      await s.create(one.admin, {
        draft: terms(),
        key: k,
        requestId: randomUUID(),
      }),
    );
    expect(
      await s.create(two.admin, {
        draft: terms(),
        key: k,
        requestId: randomUUID(),
      }),
    ).toEqual(rejected('STATE_CONFLICT'));
  });
});

describe('concurrencia', () => {
  it('dos creaciones de la misma etiqueta: una sola creación; la otra se rechaza sin efectos parciales', async () => {
    const { admin: a } = await admin();
    const s = build();
    const requests = [randomUUID(), randomUUID()];
    const results = await Promise.all(
      requests.map((requestId) =>
        s.create(a, { draft: draft(), key: key(), requestId }),
      ),
    );
    expect(results.filter((r) => r.kind === 'saved')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'rejected')).toEqual([
      rejected('STATE_CONFLICT'),
    ]);
    expect(await count('controles_idempotencia')).toBe(1);
    const winner = results.findIndex((r) => r.kind === 'saved');
    const loser = requests[1 - winner]!;
    expect(await audit(loser)).toEqual([]);
    expect(
      (
        await h.operator.query(
          "SELECT count(*)::int AS n FROM criterika.versiones_documentos_legales WHERE etiqueta_version='borrador-1'",
        )
      ).rows[0].n,
    ).toBe(1);
    expect(await count('documento_finalidades')).toBe(
      2 +
        (
          await h.operator.query(
            "SELECT count(*)::int AS n FROM criterika.documento_finalidades df JOIN criterika.versiones_documentos_legales d ON d.id=df.documento_version_id WHERE d.etiqueta_version<>'borrador-1'",
          )
        ).rows[0].n,
    );
  });

  it('dos PUT con la misma versión y claves distintas: uno se confirma y el otro recibe 412 sin perder el cambio', async () => {
    const { admin: a } = await admin();
    const s = build();
    const doc = saved(
      await s.create(a, {
        draft: draft(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    const bodies = [
      draft({ contenidoMarkdown: `Cambio A ${'a'.repeat(60)}` }),
      draft({ contenidoMarkdown: `Cambio B ${'b'.repeat(60)}` }),
    ];
    const results = await Promise.all(
      bodies.map((body) =>
        s.replace(a, {
          id: doc.id,
          draft: body,
          expectedVersion: 1n,
          key: key(),
          requestId: randomUUID(),
        }),
      ),
    );
    expect(results.filter((r) => r.kind === 'saved')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'rejected')).toEqual([
      rejected('VERSION_CONFLICT'),
    ]);
    const winner = results.findIndex((r) => r.kind === 'saved');
    const row = await stored(doc.id);
    expect(row.versionRecurso).toBe(2n);
    expect(row.contenidoMarkdown).toBe(bodies[winner]!.contenidoMarkdown);
    expect(await count('controles_idempotencia')).toBe(2);
  });

  it('la misma clave en paralelo produce un único efecto y una recuperación coherente, sin doble auditoría', async () => {
    const { admin: a } = await admin();
    const s = build();
    const k = key();
    const results = await Promise.all(
      [randomUUID(), randomUUID()].map((requestId) =>
        s.create(a, { draft: draft(), key: k, requestId }),
      ),
    );
    const ok = results.map(saved);
    expect(ok.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect(ok[0]!.document).toEqual(ok[1]!.document);
    expect(ok[0]!.status).toBe(201);
    expect(
      (
        await h.operator.query(
          "SELECT count(*)::int AS n FROM criterika.versiones_documentos_legales WHERE etiqueta_version='borrador-1'",
        )
      ).rows[0].n,
    ).toBe(1);
    expect(await count('controles_idempotencia')).toBe(1);
    const events = (
      await h.operator.query(
        "SELECT count(*)::int AS n FROM criterika.eventos_auditoria WHERE recurso_tipo='versiones_documentos_legales' AND accion='INSERT' AND recurso_id=$1",
        [ok[0]!.document.id],
      )
    ).rows[0].n;
    expect(events).toBe(1);
  });

  it('un borrador editado mientras otra transacción lo publica no sobrescribe la versión publicada', async () => {
    const { admin: a } = await admin();
    const s = build();
    const doc = saved(
      await s.create(a, {
        draft: terms(),
        key: key(),
        requestId: randomUUID(),
      }),
    ).document;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let pid = 0;
    const publishing = h.runner.run(
      {
        tipo: 'ADMINISTRADOR',
        actorId: ADMIN_ID,
        requestId: randomUUID(),
        motivo: 'Publicación ficticia de prueba.',
      },
      async (tx) => {
        pid = (await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const r = await publication.publish(
          tx,
          doc.id,
          1n,
          true,
          () => new Date(),
        );
        expect(r.kind).toBe('saved');
        await gate;
      },
    );
    publishing.catch(() => undefined);
    while (!pid) await new Promise((r) => setTimeout(r, 10));
    const edit = s.replace(a, {
      id: doc.id,
      draft: terms({ contenidoMarkdown: `Edición tardía ${'t'.repeat(60)}` }),
      expectedVersion: 1n,
      key: key(),
      requestId: randomUUID(),
    });
    const deadline = Date.now() + 5000;
    for (;;) {
      const { rows } = await h.operator.query(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [pid],
      );
      if (rows[0].n > 0) break;
      if (Date.now() > deadline) {
        release();
        throw new Error('sin espera de bloqueo');
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await publishing;
    // The publication bumped the version, and the repository evaluates the
    // precondition first: the stale edit is a 412. With the version it now
    // carries, the same edit is a 409 because the document is published.
    expect(await edit).toEqual(rejected('VERSION_CONFLICT'));
    const row = await stored(doc.id);
    expect(
      await s.replace(a, {
        id: doc.id,
        draft: terms({ contenidoMarkdown: `Edición tardía ${'t'.repeat(60)}` }),
        expectedVersion: row.versionRecurso,
        key: key(),
        requestId: randomUUID(),
      }),
    ).toEqual(rejected('STATE_CONFLICT'));
    expect(row.publicadoEn).not.toBeNull();
    expect(row.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(row.contenidoMarkdown).toBe(UNICODE);
    expect(row.contenidoMarkdown).toBe(UNICODE);
  });
});
