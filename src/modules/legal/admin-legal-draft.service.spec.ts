import type { PoolClient } from 'pg';
import {
  AdminLegalDraftService,
  DRAFTS_ROUTE,
} from './admin-legal-draft.service.js';
import type { AdminLegalDocumentSnapshot } from './repositories/legal-document.types.js';

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const DOC_ID = '00000000-0000-4000-8000-000000000501';
const admin = {
  accountId: ADMIN_ID,
  sessionId: 's1',
  permissions: ['ADMIN_MANAGE'],
} as never;
const draft = {
  tipo: 'AVISO_PRIVACIDAD' as const,
  version: 'v1',
  contenidoMarkdown: 'x'.repeat(60),
  tipoCambio: 'CONTRACTUAL' as const,
  finalidades: [
    { id: 'analitica', descripcion: 'd', necesaria: true as const },
  ],
};
const snapshot = (version = 1n): AdminLegalDocumentSnapshot => ({
  ...draft,
  id: DOC_ID,
  publicadoEn: null,
  sha256: null,
  versionRecurso: version,
  requiereAceptacion: true,
  vigente: false,
});

function setup(
  options: {
    authorized?: boolean[];
    claim?: unknown;
    result?: unknown;
  } = {},
) {
  const calls: string[] = [];
  const authorized = [...(options.authorized ?? [])];
  const contexts: unknown[] = [];
  let ticks = 0;
  const tx = {
    query: vi.fn(async () => {
      calls.push('account-lock');
      return { rowCount: 1, rows: [] };
    }),
  } as unknown as PoolClient;
  const runner = {
    run: vi.fn(
      async <T>(context: unknown, work: (t: PoolClient) => Promise<T>) => {
        contexts.push(context);
        calls.push('begin');
        return work(tx);
      },
    ),
  };
  const findActive = vi.fn(async () => {
    calls.push('session');
    return (authorized.length ? authorized.shift() : true)
      ? ({} as never)
      : null;
  });
  const lockForRead = vi.fn(async () => {
    calls.push('session-lock');
  });
  const create = vi.fn(async (..._args: unknown[]) => {
    calls.push('persist');
    return (options.result ?? { kind: 'saved', document: snapshot() }) as never;
  });
  const replace = vi.fn(async (..._args: unknown[]) => {
    calls.push('persist');
    return (options.result ?? {
      kind: 'saved',
      document: snapshot(4n),
    }) as never;
  });
  const claim = vi.fn(async (..._args: unknown[]) => {
    calls.push('claim');
    return (options.claim ?? { kind: 'NEW', id: 'claim-1' }) as never;
  });
  const confirm = vi.fn(async (..._args: unknown[]) => {
    calls.push('confirm');
  });
  const service = new AdminLegalDraftService({
    runner: runner as never,
    sessions: { findActive, lockForRead },
    drafts: { create, replace },
    idempotency: { claim, confirm },
    clock: () => {
      calls.push('clock');
      return new Date(1_800_000_000_000 + ticks++ * 1000);
    },
  });
  return {
    service,
    calls,
    contexts,
    runner: runner as never,
    findActive,
    lockForRead,
    create,
    replace,
    claim,
    confirm,
  };
}
const createInput = { draft, key: 'k-1', requestId: 'req-1' };
const replaceInput = {
  ...createInput,
  id: DOC_ID,
  expectedVersion: 3n,
};

describe('AdminLegalDraftService', () => {
  it('orden: cuenta, sesión, nueva comprobación, clave, nueva comprobación, escritura, comprobación final, confirmación', async () => {
    const t = setup();
    const r = await t.service.create(admin, createInput);
    expect(r).toMatchObject({ kind: 'saved', status: 201, replayed: false });
    expect(t.calls.filter((c) => c !== 'clock')).toEqual([
      'begin',
      'account-lock',
      'session',
      'session-lock',
      'session',
      'claim',
      'account-lock',
      'session',
      'persist',
      'account-lock',
      'session',
      'confirm',
    ]);
    expect(t.contexts).toEqual([
      { tipo: 'ADMINISTRADOR', actorId: ADMIN_ID, requestId: 'req-1' },
    ]);
    expect(t.confirm).toHaveBeenCalledWith(
      expect.anything(),
      'claim-1',
      201,
      expect.objectContaining({ id: DOC_ID, versionRecurso: 1 }),
    );
  });

  it('cada comprobación lee un instante nuevo', async () => {
    const t = setup();
    await t.service.create(admin, createInput);
    const instants = t.findActive.mock.calls.map((c) => (c as unknown[])[4]);
    expect(instants).toHaveLength(4);
    expect(new Set(instants.map((i) => (i as Date).getTime())).size).toBe(4);
  });

  it('la clave incluye cuenta, sesión, método y ruta efectiva con el UUID; la huella lleva cuerpo y If-Match', async () => {
    const post = setup();
    await post.service.create(admin, createInput);
    expect(post.claim).toHaveBeenCalledWith(
      expect.anything(),
      {
        cuentaId: ADMIN_ID,
        sesionId: 's1',
        metodo: 'POST',
        ruta: DRAFTS_ROUTE,
        clave: 'k-1',
      },
      { documento: draft, ifMatch: null },
      expect.any(Date),
      expect.any(Function),
    );
    const put = setup();
    await put.service.replace(admin, replaceInput);
    expect(put.claim).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metodo: 'PUT',
        ruta: `${DRAFTS_ROUTE}/${DOC_ID}`,
      }),
      { documento: draft, ifMatch: '3' },
      expect.any(Date),
      expect.any(Function),
    );
    expect(put.replace).toHaveBeenCalledWith(
      expect.anything(),
      DOC_ID,
      3n,
      draft,
    );
    expect(put.confirm).toHaveBeenCalledWith(
      expect.anything(),
      'claim-1',
      200,
      expect.anything(),
    );
  });

  it('una versión mayor que la exponible llega como valor que no puede coincidir', async () => {
    const t = setup({ result: { kind: 'version_conflict' } });
    const r = await t.service.replace(admin, {
      ...replaceInput,
      expectedVersion: 99999999999999999999999n,
    });
    expect(r).toEqual({ kind: 'rejected', code: 'VERSION_CONFLICT' });
    expect(t.replace.mock.calls[0]![2]).toBe(9007199254740992n);
    expect(t.claim.mock.calls[0]![2]).toMatchObject({
      ifMatch: '99999999999999999999999',
    });
  });

  it('sesión o cuenta no autorizada en cada punto: 401 y nada más se ejecuta', async () => {
    // findActive se consulta en: 1 cuenta/sesión, 2 tras el bloqueo, 3 tras la clave, 4 tras la escritura
    const expected = [
      ['claim', 'persist', 'confirm'],
      ['claim', 'persist', 'confirm'],
      ['persist', 'confirm'],
      ['confirm'],
    ];
    for (let point = 0; point < 4; point++) {
      const t = setup({
        authorized: Array.from({ length: point }, () => true).concat(false),
      });
      expect(await t.service.create(admin, createInput)).toEqual({
        kind: 'rejected',
        code: 'AUTHENTICATION_REQUIRED',
      });
      for (const call of expected[point]!)
        expect(t.calls, `punto ${point}`).not.toContain(call);
    }
  });

  it('replay: devuelve lo guardado con su estado, tras comprobar la sesión, sin escribir', async () => {
    const stored = { id: DOC_ID, versionRecurso: 2 };
    for (const [status, method] of [
      [201, 'create'],
      [200, 'replace'],
    ] as const) {
      const t = setup({
        claim: { kind: 'REPLAY', codigoHttp: status, respuesta: stored },
      });
      const r =
        method === 'create'
          ? await t.service.create(admin, createInput)
          : await t.service.replace(admin, replaceInput);
      expect(r).toEqual({
        kind: 'saved',
        status,
        document: stored,
        replayed: true,
      });
      expect(t.create).not.toHaveBeenCalled();
      expect(t.replace).not.toHaveBeenCalled();
      expect(t.confirm).not.toHaveBeenCalled();
    }
    const revoked = setup({
      claim: { kind: 'REPLAY', codigoHttp: 201, respuesta: stored },
      authorized: [true, true, false],
    });
    expect(await revoked.service.create(admin, createInput)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it('resultados de la clave: reutilizada, en proceso y vencida', async () => {
    for (const [kind, code] of [
      ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
      ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
      ['EXPIRED', 'STATE_CONFLICT'],
    ] as const) {
      const t = setup({ claim: { kind } });
      expect(await t.service.create(admin, createInput)).toEqual({
        kind: 'rejected',
        code,
      });
      expect(t.create).not.toHaveBeenCalled();
      expect(t.confirm).not.toHaveBeenCalled();
    }
  });

  it('resultados del repositorio: 404, 412 y 409; ninguno confirma la clave', async () => {
    for (const [kind, code] of [
      ['not_found', 'RESOURCE_NOT_FOUND'],
      ['version_conflict', 'VERSION_CONFLICT'],
      ['already_published', 'STATE_CONFLICT'],
      ['version_label_conflict', 'STATE_CONFLICT'],
    ] as const) {
      const t = setup({ result: { kind } });
      expect(await t.service.replace(admin, replaceInput)).toEqual({
        kind: 'rejected',
        code,
      });
      expect(t.confirm).not.toHaveBeenCalled();
    }
  });

  it('resultados de publicación o errores internos no se convierten en errores del cliente', async () => {
    const t = setup({ result: { kind: 'invalid_purposes' } });
    await expect(t.service.create(admin, createInput)).rejects.toThrow(
      'Resultado inesperado',
    );
    const failing = setup();
    failing.create.mockRejectedValueOnce(new Error('fallo interno'));
    await expect(failing.service.create(admin, createInput)).rejects.toThrow(
      'fallo interno',
    );
    const noConfirm = setup();
    noConfirm.confirm.mockRejectedValueOnce(new Error('sin confirmar'));
    await expect(noConfirm.service.create(admin, createInput)).rejects.toThrow(
      'sin confirmar',
    );
  });

  it('la respuesta guardada y devuelta es la proyección exacta, sin banderas internas', async () => {
    const t = setup();
    const r = await t.service.create(admin, createInput);
    if (r.kind !== 'saved') throw new Error('sin documento');
    expect(Object.keys(r.document).sort()).toEqual([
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
    expect(t.confirm.mock.calls[0]![3]).toEqual(r.document);
  });
});
