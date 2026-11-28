import {
  MaintenanceRoleRequiredError,
  assertMaintenanceRole,
  purgeErrorCode,
} from './purge-worker.js';

describe('purge worker helpers', () => {
  it('acepta un login miembro de criterika_maintenance', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [{ ok: true }] }) };
    await expect(assertMaintenanceRole(pool)).resolves.toBeUndefined();
  });

  it('se detiene si el login no pertenece al rol de mantenimiento', async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [{ ok: false }] }),
    };
    await expect(assertMaintenanceRole(pool)).rejects.toBeInstanceOf(
      MaintenanceRoleRequiredError,
    );
  });

  it('solo expone códigos seguros', () => {
    expect(purgeErrorCode(new MaintenanceRoleRequiredError())).toBe(
      'MAINTENANCE_ROLE_REQUIRED',
    );
    expect(
      purgeErrorCode(new Error('Configuración inválida: PURGE_BATCH.')),
    ).toBe('Configuración inválida: PURGE_BATCH.');
    expect(
      purgeErrorCode(new Error('password authentication failed for secreto')),
    ).toBe('PURGE_START_FAILED');
    expect(purgeErrorCode('x')).toBe('PURGE_START_FAILED');
  });
});
