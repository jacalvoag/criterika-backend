import { AcceptancePositionError } from '../legal/repositories/legal-acceptance.repository.js';
import { PersistenceInvariantError } from '../../database/persistence-values.js';
import { AdminWriteRejection } from '../security/admin-write-executor.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import { AdminPlayerService } from './admin-player.service.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const PLAYER = '5a3d816f-a27e-4ebf-8183-cf6071829304';
const ATTEMPT = '6b4e927a-b38f-4fc0-9294-d07182930415';
const LEVEL = '7c5fa38b-c490-4ad1-85a5-e8928a041526';
const CASE = '8d60b49c-d5a1-4be2-96b6-f9a39b152637';
const AT = new Date('2026-11-29T12:00:00Z');
const admin = {
  accountId: ADMIN,
  sessionId: 'session',
  actor: { tipo: 'ADMINISTRADOR', actorId: ADMIN },
  identityConfirmedAt: AT,
  permissions: ['ADMIN_MANAGE'],
} as VerifiedAdmin;
const base = { playerId: PLAYER, key: 'k', requestId: 'r' };
const MOTIVO = 'Motivo suficiente del caso.';
const state = (over: object = {}) => ({
  cuentaId: PLAYER,
  gemasSaldo: 100,
  xpTotal: 50,
  vidasTotales: 5,
  proximaRegeneracionEn: null,
  rachaUltimoDia: null,
  rachaContadorHito: 0,
  rachaZona: 'Etc/UTC',
  ...over,
});
const correction = { id: CASE, creadaEn: new Date('2026-11-29T12:00:01Z') };

function build(confirmed: Date | null = new Date('2026-11-29T11:58:00Z')) {
  const execute = vi.fn().mockResolvedValue({
    kind: 'done',
    status: 201,
    body: {},
    replayed: false,
  });
  const writes = {
    identityConfirmedAt: vi.fn().mockResolvedValue(confirmed),
    lock: vi.fn().mockResolvedValue({ state: state(), reservada: 0 }),
    caseBelongsTo: vi.fn().mockResolvedValue(true),
    requestBelongsTo: vi.fn().mockResolvedValue(true),
    recordPersonalAccess: vi.fn(),
    recordCorrection: vi.fn().mockResolvedValue(correction),
    applyGems: vi.fn(),
    applyXp: vi.fn(),
    applyLives: vi.fn(),
    attempt: vi.fn(),
    approvalOf: vi.fn().mockResolvedValue(null),
    hasRewardMovement: vi.fn().mockResolvedValue(false),
    ownsCard: vi.fn().mockResolvedValue(false),
  };
  const restorer = {
    insertFirstApproval: vi.fn().mockResolvedValue({ aprobacionId: 'ap' }),
    creditLevelReward: vi.fn(),
    grantCard: vi.fn(),
    grantAttemptTerms: vi.fn().mockResolvedValue([]),
  };
  const read = vi.fn();
  const owned = {
    estadoJugador: state({ gemasSaldo: 400, xpTotal: 150 }),
    reservadas: 0,
    aprobaciones: [],
    cartasObtenidas: 0,
    evolucionesObtenidas: 0,
    terminosDesbloqueados: 0,
  };
  const economy = {
    getOwned: vi.fn().mockResolvedValue(owned),
    movementsOwned: vi.fn(),
  };
  const profiles = { getOwned: vi.fn() };
  const states = { getOwned: vi.fn() };
  const cursors = { encode: vi.fn(() => 'next'), decode: vi.fn() };
  const acceptances = {
    playerExists: vi.fn().mockResolvedValue(true),
    list: vi.fn().mockResolvedValue({ items: [], nextPosition: null }),
  };
  const service = new AdminPlayerService({
    reader: { read } as never,
    executor: { execute } as never,
    players: { list: vi.fn(), summary: vi.fn() } as never,
    writes: writes as never,
    economy: economy as never,
    path: { findForPlayer: vi.fn().mockResolvedValue([]) } as never,
    profiles: profiles as never,
    states: states as never,
    restorer,
    cursors: cursors as never,
    movementCursors: cursors as never,
    acceptanceCursors: cursors as never,
    acceptances: acceptances as never,
    clock: () => AT,
  });
  const op = () => execute.mock.calls.at(-1)![1];
  const persist = () => op().persist({} as never, () => AT);
  return {
    service,
    acceptances,
    profiles,
    states,
    writes,
    restorer,
    economy,
    execute,
    read,
    cursors,
    op,
    persist,
  };
}

const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AdminWriteRejection) return error;
    throw error;
  }
  throw new Error('No se rechazó.');
};

describe('operaciones de escritura: marco común', () => {
  it('registra el motivo como contexto, la ruta del jugador y una huella con el cuerpo, nunca con el actor', async () => {
    const t = build();
    await t.service.adjustGems(admin, {
      ...base,
      fields: { cantidad: 10, motivo: MOTIVO, casoRevisionId: null },
    });
    expect(t.op()).toMatchObject({
      method: 'POST',
      route: `/api/v1/admin/players/${PLAYER}/gem-adjustments`,
      motivo: MOTIVO,
      fingerprint: { cantidad: 10, motivo: MOTIVO, casoRevisionId: null },
    });
    expect(JSON.stringify(t.op().fingerprint)).not.toContain(ADMIN);
  });

  it.each([
    ['sin confirmación', null],
    ['vencida durante la espera', new Date('2026-11-29T11:54:59Z')],
  ])(
    'vuelve a comprobar la confirmación de identidad dentro de la transacción: %s',
    async (_n, confirmed) => {
      const t = build(confirmed);
      await t.service.adjustGems(admin, {
        ...base,
        fields: { cantidad: 10, motivo: MOTIVO, casoRevisionId: null },
      });
      const error = await rejection(t.persist());
      expect(error.code).toBe('REAUTHENTICATION_REQUIRED');
      expect(t.writes.lock).not.toHaveBeenCalled();
      expect(t.writes.recordCorrection).not.toHaveBeenCalled();
    },
  );

  it('si la confirmación vence mientras espera el bloqueo del jugador, se rechaza antes de escribir', async () => {
    const t = build();
    t.writes.identityConfirmedAt
      .mockResolvedValueOnce(new Date('2026-11-29T11:58:00Z'))
      .mockResolvedValueOnce(new Date('2026-11-29T11:54:00Z'));
    await t.service.adjustGems(admin, {
      ...base,
      fields: { cantidad: 10, motivo: MOTIVO, casoRevisionId: null },
    });
    expect((await rejection(t.persist())).code).toBe(
      'REAUTHENTICATION_REQUIRED',
    );
    expect(t.writes.lock).toHaveBeenCalledTimes(1);
    expect(t.writes.recordCorrection).not.toHaveBeenCalled();
  });

  it('un jugador inexistente es 404 sin escribir', async () => {
    const t = build();
    t.writes.lock.mockResolvedValue(null);
    await t.service.adjustXp(admin, {
      ...base,
      fields: { cantidad: 1, motivo: MOTIVO, casoRevisionId: null },
    });
    expect((await rejection(t.persist())).code).toBe('RESOURCE_NOT_FOUND');
    expect(t.writes.recordCorrection).not.toHaveBeenCalled();
  });

  it('un caso que no es del jugador es 422 con la ruta del campo', async () => {
    const t = build();
    t.writes.caseBelongsTo.mockResolvedValue(false);
    await t.service.adjustGems(admin, {
      ...base,
      fields: { cantidad: 1, motivo: MOTIVO, casoRevisionId: CASE },
    });
    const error = await rejection(t.persist());
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.errors).toEqual([
      expect.objectContaining({ path: '/casoRevisionId' }),
    ]);
    expect(t.writes.recordCorrection).not.toHaveBeenCalled();
  });
});

describe('ajuste de gemas', () => {
  const send = (t: ReturnType<typeof build>, cantidad: number) =>
    t.service.adjustGems(admin, {
      ...base,
      fields: { cantidad, motivo: MOTIVO, casoRevisionId: CASE },
    });

  it('registra corrección y movimiento con el saldo posterior y responde la economía resultante', async () => {
    const t = build();
    await send(t, -40);
    const result = await t.persist();
    expect(t.writes.recordCorrection).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        playerId: PLAYER,
        tipo: 'GEMAS',
        cantidad: -40,
        casoRevisionId: CASE,
        motivo: MOTIVO,
      }),
    );
    expect(t.writes.applyGems).toHaveBeenCalledWith({}, PLAYER, -40, 60, CASE);
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      id: CASE,
      jugadorId: PLAYER,
      campo: 'GEMAS',
      cantidad: -40,
      economia: { gemas: 60, xp: 50 },
    });
  });

  it('un ajuste que dejaría el saldo negativo es INSUFFICIENT_GEMS y no escribe', async () => {
    const t = build();
    await send(t, -101);
    expect((await rejection(t.persist())).code).toBe('INSUFFICIENT_GEMS');
    expect(t.writes.recordCorrection).not.toHaveBeenCalled();
    expect(t.writes.applyGems).not.toHaveBeenCalled();
  });

  it('el saldo exacto en cero es válido', async () => {
    const t = build();
    await send(t, -100);
    await t.persist();
    expect(t.writes.applyGems).toHaveBeenCalledWith({}, PLAYER, -100, 0, CASE);
  });

  it('un saldo que excede el entero seguro es conflicto de estado', async () => {
    const t = build();
    t.writes.lock.mockResolvedValue({
      state: state({ gemasSaldo: Number.MAX_SAFE_INTEGER }),
      reservada: 0,
    });
    await send(t, 1);
    expect((await rejection(t.persist())).code).toBe('STATE_CONFLICT');
  });
});

describe('ajuste de XP', () => {
  it('suma sin tocar el libro de gemas', async () => {
    const t = build();
    await t.service.adjustXp(admin, {
      ...base,
      fields: { cantidad: 25, motivo: MOTIVO, casoRevisionId: null },
    });
    const result = await t.persist();
    expect(t.writes.applyXp).toHaveBeenCalledWith({}, PLAYER, 75);
    expect(t.writes.applyGems).not.toHaveBeenCalled();
    expect(t.writes.recordCorrection).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ tipo: 'XP', cantidad: 25 }),
    );
    expect(result.body).toMatchObject({ campo: 'XP', economia: { xp: 75 } });
  });

  it('una XP negativa es conflicto de estado', async () => {
    const t = build();
    await t.service.adjustXp(admin, {
      ...base,
      fields: { cantidad: -51, motivo: MOTIVO, casoRevisionId: null },
    });
    expect((await rejection(t.persist())).code).toBe('STATE_CONFLICT');
    expect(t.writes.applyXp).not.toHaveBeenCalled();
  });
});

describe('ajuste de vidas', () => {
  const send = (t: ReturnType<typeof build>, cantidad: number) =>
    t.service.adjustLives(admin, {
      ...base,
      fields: { cantidad, motivo: MOTIVO, casoRevisionId: null },
    });

  it('superar cinco vidas es LIFE_CAP_EXCEEDED, no un recorte', async () => {
    const t = build();
    await send(t, 1);
    expect((await rejection(t.persist())).code).toBe('LIFE_CAP_EXCEEDED');
    expect(t.writes.applyLives).not.toHaveBeenCalled();
    expect(t.writes.recordCorrection).not.toHaveBeenCalled();
  });

  it('no retira la vida reservada por un intento en curso', async () => {
    const t = build();
    t.writes.lock.mockResolvedValue({
      state: state({
        vidasTotales: 1,
        proximaRegeneracionEn: new Date('2026-11-29T13:00:00Z'),
      }),
      reservada: 1,
    });
    await send(t, -1);
    expect((await rejection(t.persist())).code).toBe('STATE_CONFLICT');
    expect(t.writes.applyLives).not.toHaveBeenCalled();
  });

  it('bajar desde cinco inicia el reloj de regeneración una vez', async () => {
    const t = build();
    await send(t, -2);
    const result = await t.persist();
    expect(t.writes.applyLives).toHaveBeenCalledWith({}, PLAYER, {
      vidasTotales: 3,
      proximaRegeneracionEn: new Date('2026-11-29T13:00:00Z'),
    });
    expect(result.body).toMatchObject({
      campo: 'VIDAS',
      economia: { vidas: { totales: 3 } },
    });
  });

  it('un reloj faltante bajo cinco vidas es una inconsistencia, no un error del administrador', async () => {
    const t = build();
    t.writes.lock.mockResolvedValue({
      state: state({ vidasTotales: 3, proximaRegeneracionEn: null }),
      reservada: 0,
    });
    await send(t, 1);
    await expect(t.persist()).rejects.toBeInstanceOf(PersistenceInvariantError);
  });
});

describe('corrección de progreso', () => {
  const attempt = {
    id: ATTEMPT,
    nivelId: LEVEL,
    estado: 'APROBADO',
    gemasPrevistas: 150,
    xpPrevista: 100,
    cartaPrevistaId: null,
  };
  const send = (t: ReturnType<typeof build>) =>
    t.service.correctProgress(admin, {
      ...base,
      fields: { intentoAprobadoId: ATTEMPT, motivo: MOTIVO },
    });

  it('restaura aprobación, recompensa y términos una sola vez y responde progreso y economía', async () => {
    const t = build();
    t.writes.attempt.mockResolvedValue(attempt);
    t.restorer.grantAttemptTerms.mockResolvedValue(['t1']);
    await send(t);
    const result = await t.persist();
    expect(t.restorer.insertFirstApproval).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        jugadorId: PLAYER,
        nivelId: LEVEL,
        intentoOrigenId: ATTEMPT,
        gemasOtorgadas: 150,
        xpOtorgada: 100,
      }),
    );
    expect(t.restorer.creditLevelReward).toHaveBeenCalledTimes(1);
    expect(t.writes.recordCorrection).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        tipo: 'RESTAURACION_PROGRESO',
        cantidad: null,
        intentoAprobadoId: ATTEMPT,
      }),
    );
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      jugadorId: PLAYER,
      economia: { gemas: 400, xp: 150 },
      progreso: { nivelesCompletados: 0 },
    });
  });

  it('con la aprobación y la recompensa ya presentes solo completa lo que falta', async () => {
    const t = build();
    t.writes.attempt.mockResolvedValue({
      ...attempt,
      cartaPrevistaId: 'carta',
    });
    t.writes.approvalOf.mockResolvedValue({
      id: 'ap',
      intentoOrigenId: ATTEMPT,
    });
    t.writes.hasRewardMovement.mockResolvedValue(true);
    await send(t);
    await t.persist();
    expect(t.restorer.insertFirstApproval).not.toHaveBeenCalled();
    expect(t.restorer.creditLevelReward).not.toHaveBeenCalled();
    expect(t.restorer.grantCard).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ cartaId: 'carta', aprobacionOrigenId: 'ap' }),
    );
  });

  it('sin nada que restaurar es conflicto y no crea una corrección vacía', async () => {
    const t = build();
    t.writes.attempt.mockResolvedValue(attempt);
    t.writes.approvalOf.mockResolvedValue({
      id: 'ap',
      intentoOrigenId: ATTEMPT,
    });
    t.writes.hasRewardMovement.mockResolvedValue(true);
    await send(t);
    expect((await rejection(t.persist())).code).toBe('STATE_CONFLICT');
    expect(t.writes.recordCorrection).not.toHaveBeenCalled();
  });

  it('un intento que no existe para ese jugador es 404', async () => {
    const t = build();
    t.writes.attempt.mockResolvedValue(null);
    await send(t);
    expect((await rejection(t.persist())).code).toBe('RESOURCE_NOT_FOUND');
  });

  it('un intento no aprobado es conflicto: no se inventan aprobaciones', async () => {
    const t = build();
    t.writes.attempt.mockResolvedValue({ ...attempt, estado: 'REPROBADO' });
    await send(t);
    expect((await rejection(t.persist())).code).toBe('STATE_CONFLICT');
    expect(t.restorer.insertFirstApproval).not.toHaveBeenCalled();
  });

  it('un nivel ya aprobado por otro intento es conflicto: no se duplican recompensas', async () => {
    const t = build();
    t.writes.attempt.mockResolvedValue(attempt);
    t.writes.approvalOf.mockResolvedValue({
      id: 'ap',
      intentoOrigenId: 'otro',
    });
    await send(t);
    expect((await rejection(t.persist())).code).toBe('STATE_CONFLICT');
    expect(t.restorer.creditLevelReward).not.toHaveBeenCalled();
  });
});

describe('acceso a datos personales', () => {
  const fields = { motivo: MOTIVO, solicitudPrivacidadId: null };

  it('registra el acceso y devuelve el perfil con el estado efectivo', async () => {
    const t = build();
    const profile = {
      id: PLAYER,
      nombre: 'Ana',
      apellidos: 'Prueba',
      fechaNacimiento: '2000-01-01',
      correo: 'ana@example.invalid',
      avatarMediaId: null,
      situacionOperativa: 'HABILITADA',
      creadaEn: AT,
      version: 2n,
    };
    t.profiles.getOwned.mockResolvedValue(profile);
    t.states.getOwned.mockResolvedValue({
      cuentaId: PLAYER,
      evaluadaEn: AT,
      sanciones: [],
      finalidadesRestringidas: [],
    });
    await t.service.accessPersonalData(admin, { ...base, fields });
    const result = await t.persist();
    expect(t.writes.recordPersonalAccess).toHaveBeenCalledWith(
      {},
      PLAYER,
      null,
    );
    expect(t.writes.lock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: 200,
      body: { id: PLAYER, correo: 'ana@example.invalid', estado: 'ACTIVA' },
    });
  });

  it('una solicitud de otro titular es 422 y no registra el acceso', async () => {
    const t = build();
    t.profiles.getOwned.mockResolvedValue({
      id: PLAYER,
    });
    t.writes.requestBelongsTo.mockResolvedValue(false);
    await t.service.accessPersonalData(admin, {
      ...base,
      fields: { ...fields, solicitudPrivacidadId: CASE },
    });
    const error = await rejection(t.persist());
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(t.writes.recordPersonalAccess).not.toHaveBeenCalled();
  });

  it('un jugador inexistente es 404 y no registra el acceso', async () => {
    const t = build();
    t.profiles.getOwned.mockResolvedValue(null);
    await t.service.accessPersonalData(admin, { ...base, fields });
    expect((await rejection(t.persist())).code).toBe('RESOURCE_NOT_FOUND');
    expect(t.writes.recordPersonalAccess).not.toHaveBeenCalled();
  });
});

describe('lecturas', () => {
  it('un cursor ajeno o de otros filtros es INVALID_CURSOR sin consultar', async () => {
    const t = build();
    t.cursors.decode.mockReturnValue({ ok: false });
    const result = await t.service.list(admin, 'r', {
      limit: 20,
      cursor: 'x',
      q: 'a',
      estado: undefined,
    });
    expect(result).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(t.cursors.decode).toHaveBeenCalledWith('x', [ADMIN, 'a', '']);
    expect(t.read).not.toHaveBeenCalled();
  });

  it('una sesión no autorizada es AUTHENTICATION_REQUIRED', async () => {
    const t = build();
    t.read.mockResolvedValue({ authorized: false });
    expect(await t.service.get(admin, 'r', PLAYER)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it('un jugador inexistente en el detalle es 404', async () => {
    const t = build();
    t.read.mockResolvedValue({ authorized: true, value: null });
    expect(await t.service.get(admin, 'r', PLAYER)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
  });

  it('el cursor de movimientos se ata al administrador y al jugador', async () => {
    const t = build();
    t.cursors.decode.mockReturnValue({ ok: false });
    await t.service.movements(admin, 'r', PLAYER, { limit: 5, cursor: 'x' });
    expect(t.cursors.decode).toHaveBeenCalledWith('x', [ADMIN, PLAYER]);
  });
});

describe('consulta administrativa de aceptaciones legales', () => {
  const fields = {
    motivo: MOTIVO,
    solicitudPrivacidadId: null,
    limit: 20,
    cursor: undefined,
  };
  it('registra motivo y pagina sin bloquear la economía ni consultar el perfil', async () => {
    const t = build();
    t.acceptances.list.mockResolvedValue({
      items: [],
      nextPosition: { acceptanceId: CASE },
    } as never);
    await t.service.accessLegalAcceptances(admin, { ...base, fields });
    expect(t.op()).toMatchObject({
      route: `/api/v1/admin/players/${PLAYER}/legal-acceptance-accesses`,
      motivo: MOTIVO,
      fingerprint: { ...fields, cursor: null },
    });
    await expect(t.persist()).resolves.toMatchObject({
      status: 200,
      body: { items: [], nextCursor: 'next' },
    });
    expect(t.acceptances.list).toHaveBeenCalledWith({}, PLAYER, 20, undefined);
    expect(t.writes.recordPersonalAccess).toHaveBeenCalledWith(
      {},
      PLAYER,
      null,
    );
    expect(t.writes.lock).not.toHaveBeenCalled();
    expect(t.profiles.getOwned).not.toHaveBeenCalled();
    expect(t.cursors.encode).toHaveBeenCalledWith(CASE, [ADMIN, PLAYER]);
  });
  it('rechaza cursores ajenos antes de abrir la operación', async () => {
    const t = build();
    t.cursors.decode.mockReturnValue({ ok: false });
    expect(
      await t.service.accessLegalAcceptances(admin, {
        ...base,
        fields: { ...fields, cursor: 'ajeno' },
      }),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.cursors.decode).toHaveBeenCalledWith('ajeno', [ADMIN, PLAYER]);
  });
  it('rechaza un ancla que ya no existe sin registrar acceso', async () => {
    const t = build();
    t.acceptances.list.mockRejectedValue(new AcceptancePositionError());
    await t.service.accessLegalAcceptances(admin, { ...base, fields });
    expect((await rejection(t.persist())).code).toBe('INVALID_CURSOR');
    expect(t.writes.recordPersonalAccess).not.toHaveBeenCalled();
  });
  it('no expone historial de cuentas inexistentes o administrativas', async () => {
    const t = build();
    t.acceptances.playerExists.mockResolvedValue(false);
    await t.service.accessLegalAcceptances(admin, { ...base, fields });
    expect((await rejection(t.persist())).code).toBe('RESOURCE_NOT_FOUND');
    expect(t.acceptances.list).not.toHaveBeenCalled();
    expect(t.writes.recordPersonalAccess).not.toHaveBeenCalled();
  });
  it('rechaza la solicitud de otro titular antes de consultar aceptaciones', async () => {
    const t = build();
    t.writes.requestBelongsTo.mockResolvedValue(false);
    await t.service.accessLegalAcceptances(admin, {
      ...base,
      fields: { ...fields, solicitudPrivacidadId: CASE },
    });
    expect((await rejection(t.persist())).code).toBe('VALIDATION_FAILED');
    expect(t.acceptances.list).not.toHaveBeenCalled();
  });
  it('no devuelve datos si falla la auditoría', async () => {
    const t = build();
    t.writes.recordPersonalAccess.mockRejectedValue(
      new Error('auditoría no disponible'),
    );
    await t.service.accessLegalAcceptances(admin, { ...base, fields });
    await expect(t.persist()).rejects.toThrow('auditoría no disponible');
  });
  it('revalida identidad reciente en la transacción', async () => {
    const t = build(null);
    await t.service.accessLegalAcceptances(admin, { ...base, fields });
    expect((await rejection(t.persist())).code).toBe(
      'REAUTHENTICATION_REQUIRED',
    );
    expect(t.acceptances.playerExists).not.toHaveBeenCalled();
  });
});
