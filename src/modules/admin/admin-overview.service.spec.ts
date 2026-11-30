import { AdminOverviewService } from './admin-overview.service.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';

const admin: VerifiedAdmin = {
  accountId: '00000000-0000-4000-8000-000000000001',
  sessionId: 'ses',
  actor: {
    tipo: 'ADMINISTRADOR',
    actorId: '00000000-0000-4000-8000-000000000001',
  },
  identityConfirmedAt: null,
  permissions: ['AUTH_ADMIN', 'ADMIN_MANAGE'],
};
const AT = new Date('2026-11-29T12:00:00.123Z');

function build(
  options: {
    authorized?: boolean;
    identity?: { id: string; nombre: string } | null;
  } = {},
) {
  const identity = vi.fn(async () =>
    options.identity === undefined
      ? { id: admin.accountId, nombre: 'Administrador Uno' }
      : options.identity,
  );
  const dashboard = vi.fn(async () => ({
    jugadores: 12,
    unidadesPublicadas: 3,
    nivelesPublicados: 9,
    sancionesVigentes: 2,
    casosPendientes: 1,
    solicitudesPrivacidadPendientes: 4,
    suspensionesPorVencer: [
      {
        id: 's1',
        jugadorId: 'p1',
        tipo: 'TEMPORAL' as const,
        motivo: 'Motivo suficiente',
        administradorId: admin.accountId,
        inicio: new Date('2026-11-28T12:00:00.000Z'),
        venceEn: new Date('2026-11-30T09:00:00.000Z'),
        levantadaEn: null,
        version: 2,
      },
    ],
  }));
  const reader = {
    read: vi.fn(
      async (
        _admin: unknown,
        _requestId: string,
        work: (tx: never, at: Date) => Promise<unknown>,
      ) =>
        options.authorized === false
          ? { authorized: false }
          : { authorized: true, value: await work({} as never, AT) },
    ),
  };
  const service = new AdminOverviewService({
    reader: reader as never,
    overview: { identity, dashboard },
  });
  return { service, identity, dashboard, reader };
}

describe('AdminOverviewService.identity', () => {
  it('devuelve exactamente id, nombre y rol de la cuenta de la sesión', async () => {
    const { service, identity } = build();
    expect(await service.identity(admin, 'req')).toEqual({
      kind: 'ok',
      value: {
        id: admin.accountId,
        nombre: 'Administrador Uno',
        rol: 'ADMINISTRADOR',
      },
    });
    expect(identity).toHaveBeenCalledWith(expect.anything(), admin.accountId);
  });
  it.each([
    ['sesión no autorizada', { authorized: false }],
    ['cuenta que ya no es administrador habilitado', { identity: null }],
  ])('%s: 401', async (_name, options) => {
    const { service } = build(options);
    expect(await service.identity(admin, 'req')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });
});

describe('AdminOverviewService.dashboard', () => {
  it('proyecta el contrato exacto con el instante de lectura', async () => {
    const { service, dashboard } = build();
    const result = await service.dashboard(admin, 'req');
    expect(dashboard).toHaveBeenCalledWith(expect.anything(), AT);
    expect(result).toEqual({
      kind: 'ok',
      value: {
        jugadores: 12,
        unidadesPublicadas: 3,
        nivelesPublicados: 9,
        sancionesVigentes: 2,
        suspensionesPorVencer: [
          {
            id: 's1',
            jugadorId: 'p1',
            tipo: 'TEMPORAL',
            motivo: 'Motivo suficiente',
            administradorId: admin.accountId,
            inicio: '2026-11-28T12:00:00.000Z',
            venceEn: '2026-11-30T09:00:00.000Z',
            levantadaEn: null,
            vigente: true,
            version: 2,
          },
        ],
        casosPendientes: 1,
        solicitudesPrivacidadPendientes: 4,
        generadoEn: '2026-11-29T12:00:00.123Z',
      },
    });
  });
  it('sin autorización no consulta contadores', async () => {
    const { service, dashboard } = build({ authorized: false });
    expect(await service.dashboard(admin, 'req')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(dashboard).not.toHaveBeenCalled();
  });
});
