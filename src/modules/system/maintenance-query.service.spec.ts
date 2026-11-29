import { MaintenanceQueryService } from './maintenance-query.service.js';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const admin = {
  accountId: ACCOUNT,
  sessionId: 'sesion-1',
  actor: { tipo: 'ADMINISTRADOR' as const, actorId: ACCOUNT },
  identityConfirmedAt: null,
  permissions: ['ADMIN_AUDIT_READ'],
} as never;
const status = {
  tareas: [
    {
      nombre: 'INTENTOS',
      ultimaEjecucionEn: null,
      ultimoExitoEn: null,
      estado: 'PENDIENTE',
      pendientes: 0,
      codigoError: null,
    },
    {
      nombre: 'DEPURACION',
      ultimaEjecucionEn: '2026-11-28T10:00:00.000Z',
      ultimoExitoEn: null,
      estado: 'ERROR',
      pendientes: 3,
      codigoError: 'TASK_FAILED',
    },
  ],
};

describe('MaintenanceQueryService', () => {
  const query = vi.fn();
  const tx = { query };
  const run = vi.fn();
  const findActive = vi.fn();
  const get = vi.fn();
  const now = new Date('2026-11-28T12:00:00.000Z');
  const service = new MaintenanceQueryService({
    runner: { run },
    sessions: { findActive },
    maintenance: { get },
    clock: () => now,
  });

  beforeEach(() => {
    query.mockReset().mockResolvedValue({ rowCount: 1, rows: [{ id: 'a' }] });
    run.mockReset().mockImplementation((_c, work) => work(tx));
    findActive.mockReset().mockResolvedValue({ id: 'sesion-1' });
    get.mockReset().mockResolvedValue(status);
  });

  it('contexto ADMINISTRADOR con la cuenta del guard y requestId', async () => {
    await service.get(admin, 'req-1');
    expect(run).toHaveBeenCalledWith(
      { tipo: 'ADMINISTRADOR', actorId: ACCOUNT, requestId: 'req-1' },
      expect.any(Function),
    );
  });
  it('devuelve lo persistido sin reinterpretarlo', async () => {
    expect(await service.get(admin, 'r')).toEqual({ kind: 'status', status });
  });
  it('revalida la sesión con el reloj antes de leer estados', async () => {
    await service.get(admin, 'r');
    expect(findActive).toHaveBeenCalledWith(
      tx,
      ACCOUNT,
      'sesion-1',
      'ADMINISTRADOR',
      now,
    );
    expect(findActive.mock.invocationCallOrder[0]).toBeLessThan(
      get.mock.invocationCallOrder[0],
    );
  });
  it('sesión inactiva: 401 sin leer estados', async () => {
    findActive.mockResolvedValue(null);
    expect(await service.get(admin, 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(get).not.toHaveBeenCalled();
  });
  it('cuenta inhabilitada: 401 sin consultar sesión ni estados', async () => {
    query.mockResolvedValue({ rowCount: 0, rows: [] });
    expect((await service.get(admin, 'r')).kind).toBe('rejected');
    expect(findActive).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
  it('un fallo del repositorio se propaga, no se simula éxito', async () => {
    get.mockRejectedValue(new Error('catálogo incompleto'));
    await expect(service.get(admin, 'r')).rejects.toThrow('catálogo');
  });
});
