import { AdministrativeReadForbiddenError } from '../../database/administrative-read.js';
import { AuditCursorProtection } from './audit-cursor.js';
import { AuditQueryService } from './audit-query.service.js';
import type { AuditEventRecord } from './repositories/audit-read.repository.js';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const admin = {
  accountId: ACCOUNT,
  sessionId: 'sesion-1',
  actor: { tipo: 'ADMINISTRADOR' as const, actorId: ACCOUNT },
  identityConfirmedAt: null,
  permissions: ['ADMIN_AUDIT_READ'],
} as never;
const record = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    administradorId: null,
    administradorNombre: null,
    actorTipo: 'JUGADOR',
    accion: 'UPDATE',
    recursoTipo: 'cuentas',
    recursoId: ACCOUNT,
    ocurridoEn: '2026-11-28T10:00:00.000001Z',
    motivo: null,
    cambios: [{ campo: 'nombre', anterior: 'A', posterior: 'B', secreto: 1 }],
    requestId: '5a3d816f-a27e-4ebf-8183-cf6071829304',
    resultado: 'CONFIRMADO',
    expiraEn: '2027-11-28T10:00:00.000001Z',
    ip: '10.0.0.1',
    ...extra,
  }) as unknown as AuditEventRecord;

describe('AuditQueryService', () => {
  const query = vi.fn();
  const tx = { query };
  const order: string[] = [];
  const run = vi.fn();
  const findActive = vi.fn();
  const list = vi.fn();
  const get = vi.fn();
  const cursors = new AuditCursorProtection(Buffer.alloc(32, 3));
  const now = new Date('2026-11-28T12:00:00.000Z');
  const clock = vi.fn(() => now);
  const service = new AuditQueryService({
    runner: { run },
    sessions: { findActive },
    audit: { list, get },
    cursors,
    clock,
  });

  beforeEach(() => {
    order.length = 0;
    query
      .mockReset()
      .mockResolvedValue({ rowCount: 1, rows: [{ id: ACCOUNT }] });
    run.mockReset().mockImplementation((_c, work) => work(tx));
    findActive.mockReset().mockImplementation(() => {
      order.push('sesion');
      return Promise.resolve({ id: 'sesion-1' });
    });
    list.mockReset().mockResolvedValue({ items: [], nextPosition: null });
    get.mockReset();
  });

  it('contexto ADMINISTRADOR con la cuenta del guard y requestId', async () => {
    await service.list(admin, {}, 'req-1');
    expect(run).toHaveBeenCalledWith(
      { tipo: 'ADMINISTRADOR', actorId: ACCOUNT, requestId: 'req-1' },
      expect.any(Function),
    );
  });
  it('revalida la sesión con un instante nuevo antes de leer', async () => {
    await service.list(admin, {}, 'r');
    expect(findActive).toHaveBeenCalledWith(
      tx,
      ACCOUNT,
      'sesion-1',
      'ADMINISTRADOR',
      now,
    );
    expect(findActive.mock.invocationCallOrder[0]).toBeLessThan(
      list.mock.invocationCallOrder[0],
    );
  });
  it('sesión ya no activa: 401 sin leer auditoría', async () => {
    findActive.mockResolvedValue(null);
    expect(await service.list(admin, {}, 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(await service.get(admin, 'x', 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(list).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
  it('proyecta exactamente el contrato y descarta campos extra', async () => {
    list.mockResolvedValue({ items: [record('a')], nextPosition: null });
    const r = await service.list(admin, {}, 'r');
    if (r.kind !== 'page') throw new Error('page');
    expect(Object.keys(r.page.items[0]).sort()).toEqual(
      [
        'accion',
        'actorTipo',
        'administradorId',
        'administradorNombre',
        'cambios',
        'expiraEn',
        'id',
        'motivo',
        'ocurridoEn',
        'recursoId',
        'recursoTipo',
        'requestId',
        'resultado',
      ].sort(),
    );
    expect(r.page.items[0].cambios[0]).toEqual({
      campo: 'nombre',
      anterior: 'A',
      posterior: 'B',
    });
    expect(r.page.items[0].administradorId).toBeNull();
  });
  it('devuelve el nombre del autor, aunque sea otro administrador, en lista y detalle', async () => {
    const author = record('a', {
      actorTipo: 'ADMINISTRADOR',
      administradorId: '00000000-0000-4000-8000-000000000002',
      administradorNombre: 'María Prueba',
    });
    list.mockResolvedValue({ items: [author], nextPosition: null });
    get.mockResolvedValue(author);
    const page = await service.list(admin, {}, 'r');
    const detail = await service.get(admin, 'a', 'r');
    if (page.kind !== 'page' || detail.kind !== 'event')
      throw new Error('event');
    expect(page.page.items[0].administradorNombre).toBe('María Prueba');
    expect(detail.event.administradorNombre).toBe('María Prueba');
    expect(detail.event.administradorId).not.toBe(ACCOUNT);
  });
  it('no atribuye nombres administrativos a otros tipos de actor', async () => {
    get.mockResolvedValue(record('a', { administradorNombre: 'No mostrar' }));
    const detail = await service.get(admin, 'a', 'r');
    if (detail.kind !== 'event') throw new Error('event');
    expect(detail.event.administradorNombre).toBeNull();
  });
  it('emite cursor para la siguiente página y lo acepta de vuelta', async () => {
    const position = {
      ocurridoEn: '2026-11-28T10:00:00.000001Z',
      id: '5a3d816f-a27e-4ebf-8183-cf6071829304',
    };
    list.mockResolvedValueOnce({
      items: [record('a')],
      nextPosition: position,
    });
    const first = await service.list(
      admin,
      { accion: 'UPDATE', limit: '1' },
      'r',
    );
    if (first.kind !== 'page' || !first.page.nextCursor) throw new Error('cur');
    await service.list(
      admin,
      { accion: 'UPDATE', limit: '1', cursor: first.page.nextCursor },
      'r',
    );
    expect(list.mock.calls[1][3]).toEqual(position);
    expect(list.mock.calls[1][1]).toEqual({ accion: 'UPDATE' });
  });
  it('cursor de otros filtros: INVALID_CURSOR sin abrir transacción', async () => {
    const cursor = cursors.encode(
      {
        ocurridoEn: '2026-11-28T10:00:00.000001Z',
        id: '5a3d816f-a27e-4ebf-8183-cf6071829304',
      },
      { accountId: ACCOUNT, filters: { accion: 'UPDATE' } },
    );
    expect(
      await service.list(admin, { accion: 'DELETE', cursor }, 'r'),
    ).toEqual({ kind: 'rejected', code: 'INVALID_CURSOR' });
    expect(run).not.toHaveBeenCalled();
  });
  it('filtros inválidos: VALIDATION_FAILED sin transacción', async () => {
    expect(await service.list(admin, { limit: '0' }, 'r')).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
    });
    expect(run).not.toHaveBeenCalled();
  });
  it('detalle: existente y 404 si no existe o expiró', async () => {
    get.mockResolvedValueOnce(record('a')).mockResolvedValueOnce(null);
    const ok = await service.get(admin, 'a', 'r');
    expect(ok.kind).toBe('event');
    expect(await service.get(admin, 'b', 'r')).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
  });
  it('cuenta deshabilitada: 401 sin consultar sesión ni auditoría', async () => {
    query.mockResolvedValue({ rowCount: 0, rows: [] });
    expect(await service.list(admin, {}, 'r')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(findActive).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });
  it('una falla distinta de contexto administrativo se propaga', async () => {
    list.mockRejectedValue(new Error('boom'));
    await expect(service.list(admin, {}, 'r')).rejects.toThrow('boom');
    expect(AdministrativeReadForbiddenError).toBeDefined();
  });
});
