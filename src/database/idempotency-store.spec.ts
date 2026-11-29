import {
  IdempotencyStore,
  idempotencyFromEnvironment,
} from './idempotency-store.js';

const keys = {
  IDEMPOTENCY_HMAC_KEY_BASE64: Buffer.alloc(32, 11).toString('base64'),
  IDEMPOTENCY_ENCRYPTION_KEY_BASE64: Buffer.alloc(32, 22).toString('base64'),
};
const identity = {
  cuentaId: 'jugador-ficticio',
  sesionId: 'sesion-ficticia',
  metodo: 'POST' as const,
  ruta: '/levels/nivel-ficticio/attempts',
};

describe('Configuración y huellas de idempotencia', () => {
  it('exige claves completas, independientes y en base64 canónico', () => {
    expect(() => idempotencyFromEnvironment({})).toThrow(
      'IDEMPOTENCY_HMAC_KEY_BASE64',
    );
    expect(() =>
      idempotencyFromEnvironment({
        ...keys,
        IDEMPOTENCY_HMAC_KEY_BASE64: 'secreto-no-validable',
      }),
    ).toThrow();
    expect(
      () => new IdempotencyStore(Buffer.alloc(32), Buffer.alloc(32)),
    ).toThrow('independientes');
    expect(
      () => new IdempotencyStore(Buffer.alloc(31), Buffer.alloc(32)),
    ).toThrow();
    expect(idempotencyFromEnvironment(keys)).toBeInstanceOf(IdempotencyStore);
  });

  it('la huella normaliza objetos y distingue cuerpo, sesión, jugador y recurso', () => {
    const store = idempotencyFromEnvironment(keys);
    const base = store.fingerprint(identity, { b: 2, a: 1 });
    expect(base.equals(store.fingerprint(identity, { a: 1, b: 2 }))).toBe(true);
    expect(base.equals(store.fingerprint(identity, { a: 1, b: 3 }))).toBe(
      false,
    );
    expect(
      base.equals(
        store.fingerprint({ ...identity, sesionId: 'otra' }, { a: 1, b: 2 }),
      ),
    ).toBe(false);
    expect(
      base.equals(
        store.fingerprint({ ...identity, cuentaId: 'otro' }, { a: 1, b: 2 }),
      ),
    ).toBe(false);
    expect(
      base.equals(
        store.fingerprint(
          { ...identity, ruta: '/levels/otro/attempts' },
          { a: 1, b: 2 },
        ),
      ),
    ).toBe(false);
  });

  it('los errores de configuración no incluyen el valor de una clave', () => {
    const secret = 'valor-privado-ficticio';
    try {
      idempotencyFromEnvironment({
        ...keys,
        IDEMPOTENCY_ENCRYPTION_KEY_BASE64: secret,
      });
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });
});

describe('Método PUT', () => {
  const store = idempotencyFromEnvironment(keys);
  const { cuentaId, sesionId, ruta } = identity;

  it('es un método propio: su huella no coincide con la de POST ni PATCH', () => {
    const body = { documento: 'x', ifMatch: '1' };
    const put = store.fingerprint(
      { cuentaId, sesionId, ruta, metodo: 'PUT' },
      body,
    );
    expect(
      put.equals(
        store.fingerprint({ cuentaId, sesionId, ruta, metodo: 'PUT' }, body),
      ),
    ).toBe(true);
    for (const metodo of ['POST', 'PATCH', 'DELETE'] as const)
      expect(
        put.equals(
          store.fingerprint({ cuentaId, sesionId, ruta, metodo }, body),
        ),
      ).toBe(false);
  });

  it('la precondición y el cuerpo cambian la huella', () => {
    const id = { cuentaId, sesionId, ruta, metodo: 'PUT' as const };
    const base = store.fingerprint(id, { documento: 'x', ifMatch: '1' });
    expect(
      base.equals(store.fingerprint(id, { documento: 'x', ifMatch: '2' })),
    ).toBe(false);
    expect(
      base.equals(store.fingerprint(id, { documento: 'x ', ifMatch: '1' })),
    ).toBe(false);
  });
});

describe('Momento de evaluación del vencimiento', () => {
  const store = idempotencyFromEnvironment(keys);
  const delete_ = { ...identity, metodo: 'DELETE' as const };
  const body = { sessionId: 'objetivo' };
  const expiry = new Date('2026-11-28T12:00:00.000Z');

  async function markedClient(): Promise<{ query: ReturnType<typeof vi.fn> }> {
    let envelope: Buffer | undefined;
    const id = '3f2b8c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
    await store.confirm(
      {
        query: async (_sql: string, params: unknown[]) => {
          envelope = params[2] as Buffer;
          return { rowCount: 1, rows: [] };
        },
      } as never,
      id,
      204,
      null,
    );
    const row = {
      id,
      huella_solicitud: store.fingerprint(delete_, body),
      estado: 'CONFIRMADO',
      respuesta_cifrada: envelope,
      codigo_http: 204,
      expira_en: expiry,
    };
    return {
      query: vi.fn(async (sql: string) =>
        sql.includes('protocolo_idempotencia')
          ? { rows: [{ legado_hasta: new Date('2100-01-01') }], rowCount: 1 }
          : sql.includes('SELECT')
            ? { rows: [row], rowCount: 1 }
            : { rows: [], rowCount: 1 },
      ),
    };
  }
  const claim = (client: unknown, now: Date, clock?: () => Date) =>
    store.claim(client as never, { ...delete_, clave: 'k' }, body, now, clock);
  const before = new Date(expiry.getTime() - 1000);

  it('sin reloj usa la hora recibida, como antes', async () => {
    expect(await claim(await markedClient(), before)).toMatchObject({
      kind: 'REPLAY',
    });
    expect(await claim(await markedClient(), expiry)).toEqual({
      kind: 'EXPIRED',
    });
  });
  it('con reloj, juzga el vencimiento con la hora posterior a la espera', async () => {
    expect(
      await claim(
        await markedClient(),
        before,
        () => new Date(expiry.getTime() + 5),
      ),
    ).toEqual({ kind: 'EXPIRED' });
  });
  it('igualdad con el vencimiento ya es vencida y un milisegundo antes sigue vigente', async () => {
    expect(await claim(await markedClient(), before, () => expiry)).toEqual({
      kind: 'EXPIRED',
    });
    expect(
      await claim(
        await markedClient(),
        before,
        () => new Date(expiry.getTime() - 1),
      ),
    ).toMatchObject({ kind: 'REPLAY', codigoHttp: 204 });
  });
  it('lee el reloj después de consultar la marca, no antes', async () => {
    const client = await markedClient();
    const clock = vi.fn(() => before);
    await claim(client, before, clock);
    const lookup = client.query.mock.calls.findIndex(([sql]) =>
      String(sql).includes('FROM criterika.controles_idempotencia'),
    );
    expect(clock.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      client.query.mock.invocationCallOrder[lookup],
    );
  });
  it('un reloj que devuelve un instante inválido se rechaza', async () => {
    await expect(
      claim(await markedClient(), before, () => new Date(Number.NaN)),
    ).rejects.toThrow('Instante');
  });
});
