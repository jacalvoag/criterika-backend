import type { PoolClient } from 'pg';
import {
  ExternalPrivacyService,
  parseExternalPrivacyRequestInput,
  type ExternalPrivacyDependencies,
} from './external-privacy.js';
import { encodePrivacyCursor } from './player-privacy.service.js';
import type { VerifiedIntake } from './privacy-intake.js';

const body = {
  nombreSolicitante: '  Persona Solicitante ',
  tipo: 'RECTIFICACION',
  alcance: 'DATOS_ESPECIFICOS',
  descripcion: 'Solicito corregir el correo de mi cuenta.',
  rectificaciones: [{ campo: 'CORREO', valor: 'nuevo@example.invalid' }],
};

describe('parseExternalPrivacyRequestInput', () => {
  it('reutiliza las reglas de la solicitud propia y añade el nombre declarado', () => {
    expect(parseExternalPrivacyRequestInput(body)).toEqual({
      ok: true,
      value: {
        name: 'Persona Solicitante',
        request: {
          type: 'RECTIFICACION',
          scope: 'DATOS_ESPECIFICOS',
          description: 'Solicito corregir el correo de mi cuenta.',
          rectifications: [{ field: 'CORREO', value: 'nuevo@example.invalid' }],
          purposes: [],
        },
      },
    });
  });

  it('nombre ausente o fuera de rango y campos ajenos se informan juntos', () => {
    const result = parseExternalPrivacyRequestInput({
      ...body,
      nombreSolicitante: 'x'.repeat(121),
      correo: 'otra@example.invalid',
      rectificaciones: [],
    });
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_FAILED' });
    if (result.ok || result.code !== 'VALIDATION_FAILED') return;
    expect(result.errors.map((e) => `${e.path}:${e.code}`).sort()).toEqual([
      'correo:UNKNOWN_FIELD',
      'nombreSolicitante:LENGTH',
      'rectificaciones:REQUIRED',
    ]);
    const { nombreSolicitante: _omit, ...withoutName } = body;
    expect(parseExternalPrivacyRequestInput(withoutName)).toMatchObject({
      ok: false,
      errors: [{ path: 'nombreSolicitante', code: 'REQUIRED' }],
    });
  });

  it('lo que no es objeto es 400', () => {
    for (const value of [null, [], 'texto', 3])
      expect(parseExternalPrivacyRequestInput(value)).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
      });
  });
});

const WHO = {
  credentialId: '00000000-0000-4000-8000-0000000000bb',
  email: 'titular@example.test',
} as VerifiedIntake;
const KEY = '018f2d6e-0000-7000-8000-000000000003';
const ANCHOR = '00000000-0000-4000-8000-000000009300';

function setup() {
  const tx = {} as PoolClient;
  const d = {
    runner: {
      read: vi.fn((work: (t: PoolClient) => Promise<unknown>) => work(tx)),
    },
    unitOfWork: {
      execute: vi.fn().mockResolvedValue({
        kind: 'REPLAY',
        status: 202,
        body: { folio: 'PRIV-1' },
      }),
    },
    idempotency: { fingerprint: vi.fn(() => Buffer.alloc(32)) },
    intake: {
      stillActive: vi.fn().mockResolvedValue(WHO.email as string | null),
    },
    cases: {
      listByAddress: vi.fn().mockResolvedValue({ items: [], nextId: null }),
      findByAddress: vi.fn(),
      createExternal: vi.fn(),
    },
  };
  return {
    d,
    service: new ExternalPrivacyService(
      d as unknown as ExternalPrivacyDependencies,
    ),
  };
}

describe('ExternalPrivacyService.create: la repetición revalida la credencial', () => {
  it('una repetición con la credencial vigente devuelve la respuesta guardada', async () => {
    const { service } = setup();
    expect(await service.create(WHO, body, KEY, 'req-1')).toEqual({
      status: 202,
      body: { folio: 'PRIV-1' },
      replayed: true,
    });
  });

  it('una repetición con la credencial revocada o de otra dirección es 401 y no devuelve el recibo', async () => {
    const { d, service } = setup();
    d.intake.stillActive.mockResolvedValue(null);
    const revoked = await service.create(WHO, body, KEY, 'req-1');
    expect(revoked.status).toBe(401);
    expect(revoked.body).toEqual({ code: 'AUTHENTICATION_REQUIRED' });
    d.intake.stillActive.mockResolvedValue('otra@example.test');
    expect((await service.create(WHO, body, KEY, 'req-2')).status).toBe(401);
  });
});

describe('ExternalPrivacyService.list: ancla del cursor', () => {
  it('un ancla inexistente o de otra dirección es INVALID_CURSOR, no una página vacía', async () => {
    const { d, service } = setup();
    d.cases.listByAddress.mockResolvedValue(null);
    const result = await service.list(WHO, {
      cursor: encodePrivacyCursor(ANCHOR),
      limit: undefined,
    });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ code: 'INVALID_CURSOR' });
    expect(d.cases.listByAddress).toHaveBeenCalledWith(
      expect.anything(),
      WHO.email,
      expect.any(Number),
      ANCHOR,
    );
  });

  it('sin cursor y con ancla propia sigue devolviendo la página', async () => {
    const { d, service } = setup();
    d.cases.listByAddress.mockResolvedValue({ items: [], nextId: ANCHOR });
    const result = await service.list(WHO, {
      cursor: undefined,
      limit: undefined,
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      items: [],
      nextCursor: encodePrivacyCursor(ANCHOR),
    });
  });
});
