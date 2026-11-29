import { Pool } from 'pg';
/** Maintenance must be exercised without superuser; fixture/migration setup still uses the operator. */
export function maintenanceFixturePool() {
  const value =
      process.env.PERSISTENCE_TEST_MAINTENANCE_URL ??
      process.env.PERSISTENCE_TEST_ADMIN_URL ??
      '',
    u = new URL(value),
    reference = new URL(process.env.PERSISTENCE_TEST_ADMIN_URL ?? '');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(u.pathname) ||
    u.host !== reference.host ||
    u.pathname !== reference.pathname
  )
    throw new Error('Mantenimiento solo en la base local desechable.');
  const pool = new Pool({
    connectionString: value,
    max: 4,
    statement_timeout: 6000,
  });
  beforeAll(async () => {
    const { rows } = await pool.query<{
      superuser: string;
      maintenance: boolean;
    }>(
      "SELECT current_setting('is_superuser') AS superuser,pg_has_role(current_user,'criterika_maintenance','USAGE') AS maintenance",
    );
    if (rows[0]?.superuser !== 'off' || !rows[0].maintenance)
      throw new Error(
        'Usar PERSISTENCE_TEST_MAINTENANCE_URL sin superusuario y miembro de criterika_maintenance.',
      );
  });
  afterAll(() => pool.end());
  return pool;
}
