import type { PoolClient } from 'pg';
import type { IdempotencyClaim } from '../../database/idempotency-store.js';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { PrivacyRequestInput } from './player-privacy-input.js';
import {
  decodePrivacyCursor,
  encodePrivacyCursor,
  PlayerPrivacyService,
  PRIVACY_REQUESTS_ROUTE,
  type PlayerPrivacyDependencies,
} from './player-privacy.service.js';

const PLAYER: VerifiedPlayer = {
  accountId: '00000000-0000-4000-8000-0000000000c1',
  sessionId: '00000000-0000-4000-8000-0000000000d1',
  actor: { tipo: 'JUGADOR', actorId: '00000000-0000-4000-8000-0000000000c1' },
  identityConfirmedAt: null,
};
const CASE_ID = '0190b9a4-0000-7000-8000-000000000001';
const input: PrivacyRequestInput = {
  type: 'ACCESO',
  scope: 'TODOS_MIS_DATOS',
  description: 'Solicito una copia de mis datos.',
  rectifications: [],
  purposes: [],
};
const receipt = {
  id: CASE_ID,
  folio: CASE_ID,
  estado: 'RECIBIDA',
  creadaEn: '2026-11-30T00:00:00.000Z',
  limiteRespuestaEn: '2026-12-20T00:00:00.000Z',
  mensaje: 'Solicitud recibida.',
};
const message = {
  id: '0190b9a4-0000-7000-8000-000000000002',
  creadoEn: '2026-11-30T00:00:00.000Z',
  mensaje: 'Aclaración',
};

function setup(claim: IdempotencyClaim = { kind: 'NEW', id: 'claim-1' }) {
  const tx = {} as PoolClient;
  const active = vi.fn(async () => true);
  const d = {
    runner: {
      read: vi.fn((work: (tx: PoolClient) => Promise<unknown>) => work(tx)),
      run: vi.fn((_ctx: unknown, work: (tx: PoolClient) => Promise<unknown>) =>
        work(tx),
      ),
    },
    management: { lockOwned: vi.fn(async () => {}), isOwnedActive: active },
    idempotency: {
      claim: vi.fn(async () => claim),
      confirm: vi.fn(async () => {}),
    },
    cases: {
      listOwned: vi.fn(async () => ({ items: [], nextId: null })),
      findOwned: vi.fn(async () => null),
      createOwned: vi.fn(async () => ({ ok: true as const, receipt })),
      addMessage: vi.fn(async () => ({ ok: true as const, message })),
    },
    clock: () => new Date('2026-11-30T00:00:00Z'),
  };
  const service = new PlayerPrivacyService(
    d as unknown as PlayerPrivacyDependencies,
  );
  return { d, service, active };
}
const create = (s: PlayerPrivacyService) =>
  s.create(PLAYER, { input, key: 'k-1', requestId: 'r-1' });

describe('PlayerPrivacyService.create', () => {
  it('bloquea cuenta y sesión, reclama la clave con el cuerpo normalizado y confirma 202', async () => {
    const { d, service } = setup();
    expect(await create(service)).toEqual({
      kind: 'created',
      receipt,
      replayed: false,
    });
    expect(d.management.lockOwned).toHaveBeenCalledWith(
      expect.anything(),
      PLAYER.accountId,
      [PLAYER.sessionId],
    );
    expect(d.idempotency.claim).toHaveBeenCalledWith(
      expect.anything(),
      {
        cuentaId: PLAYER.accountId,
        sesionId: PLAYER.sessionId,
        metodo: 'POST',
        ruta: PRIVACY_REQUESTS_ROUTE,
        clave: 'k-1',
      },
      input,
      expect.any(Date),
      expect.any(Function),
    );
    expect(d.cases.createOwned).toHaveBeenCalledWith(
      expect.anything(),
      PLAYER.accountId,
      input,
      expect.any(Date),
    );
    expect(d.idempotency.confirm).toHaveBeenCalledWith(
      expect.anything(),
      'claim-1',
      202,
      receipt,
    );
  });

  it('sesión inactiva: 401 sin expediente', async () => {
    const { d, service, active } = setup();
    active.mockResolvedValue(false);
    expect(await create(service)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.cases.createOwned).not.toHaveBeenCalled();
  });

  it('sesión revocada mientras esperaba: rechaza y no confirma la clave', async () => {
    const { d, service, active } = setup();
    active.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await create(service)).toMatchObject({
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it('replay devuelve el comprobante original sin volver a crear', async () => {
    const { d, service } = setup({
      kind: 'REPLAY',
      codigoHttp: 202,
      respuesta: receipt,
    });
    expect(await create(service)).toEqual({
      kind: 'created',
      receipt,
      replayed: true,
    });
    expect(d.cases.createOwned).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'MISMATCH' }, 'IDEMPOTENCY_KEY_REUSED'],
    [{ kind: 'IN_PROGRESS' }, 'REQUEST_IN_PROGRESS'],
    [{ kind: 'EXPIRED' }, 'STATE_CONFLICT'],
  ] as const)('clave %o: %s', async (claim, code) => {
    const { d, service } = setup(claim as IdempotencyClaim);
    expect(await create(service)).toEqual({ kind: 'rejected', code });
    expect(d.cases.createOwned).not.toHaveBeenCalled();
  });

  it.each([
    ['UNKNOWN_PURPOSE', 'VALIDATION_FAILED'],
    ['EQUIVALENT_PENDING', 'PRIVACY_REQUEST_PENDING'],
  ] as const)('rechazo de dominio %s: %s', async (reason, code) => {
    const { d, service } = setup();
    d.cases.createOwned.mockResolvedValue({ ok: false, reason } as never);
    expect(await create(service)).toMatchObject({ kind: 'rejected', code });
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });
});

describe('PlayerPrivacyService consultas y mensajes', () => {
  it('detalle ajeno o inexistente: 404 sin distinguirlos', async () => {
    const { d, service } = setup();
    expect(await service.get(PLAYER, CASE_ID)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(d.cases.findOwned).toHaveBeenCalledWith(
      expect.anything(),
      PLAYER.accountId,
      CASE_ID,
    );
  });

  it('listado: cursor inválido, límite fuera de rango y página siguiente', async () => {
    const { d, service } = setup();
    expect(
      await service.list(PLAYER, { cursor: 'no válido', limit: undefined }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(
      await service.list(PLAYER, { cursor: undefined, limit: '101' }),
    ).toEqual({ kind: 'rejected', code: 'VALIDATION_FAILED' });
    d.cases.listOwned.mockResolvedValue({
      items: [],
      nextId: CASE_ID,
    } as never);
    const page = await service.list(PLAYER, {
      cursor: encodePrivacyCursor(CASE_ID),
      limit: '5',
    });
    expect(page).toEqual({
      kind: 'page',
      page: { items: [], nextCursor: encodePrivacyCursor(CASE_ID) },
    });
    expect(d.cases.listOwned).toHaveBeenCalledWith(
      expect.anything(),
      PLAYER.accountId,
      5,
      CASE_ID,
    );
    expect(decodePrivacyCursor(encodePrivacyCursor(CASE_ID))).toEqual({
      ok: true,
      afterId: CASE_ID,
    });
  });

  it('listado: ancla ausente en la cuenta es INVALID_CURSOR, no una página vacía', async () => {
    const { d, service } = setup();
    d.cases.listOwned.mockResolvedValue(null as never);
    expect(
      await service.list(PLAYER, {
        cursor: encodePrivacyCursor(CASE_ID),
        limit: undefined,
      }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
  });

  it('mensaje: ruta de idempotencia por expediente y 201', async () => {
    const { d, service } = setup();
    expect(
      await service.addMessage(PLAYER, {
        caseId: CASE_ID,
        message: 'Aclaración',
        key: 'k-2',
        requestId: 'r-2',
      }),
    ).toEqual({ kind: 'created', message, replayed: false });
    expect(d.idempotency.claim).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        ruta: `${PRIVACY_REQUESTS_ROUTE}/${CASE_ID}/messages`,
      }),
      { mensaje: 'Aclaración' },
      expect.any(Date),
      expect.any(Function),
    );
    expect(d.idempotency.confirm).toHaveBeenCalledWith(
      expect.anything(),
      'claim-1',
      201,
      message,
    );
  });

  it.each([
    ['NOT_FOUND', 'RESOURCE_NOT_FOUND'],
    ['CASE_CLOSED', 'STATE_CONFLICT'],
  ] as const)('mensaje rechazado %s: %s', async (reason, code) => {
    const { d, service } = setup();
    d.cases.addMessage.mockResolvedValue({ ok: false, reason } as never);
    expect(
      await service.addMessage(PLAYER, {
        caseId: CASE_ID,
        message: 'x',
        key: 'k',
        requestId: 'r',
      }),
    ).toEqual({ kind: 'rejected', code });
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });
});
