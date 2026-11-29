import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
/** A suite owns its fictitious legal pair; another HTTP suite must not decide whether registration exists. */
export async function resetRegistrationFixture() {
  const value = process.env.PERSISTENCE_TEST_ADMIN_URL ?? '',
    u = new URL(value);
  if (
    process.env.NODE_ENV !== 'test' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
    !/^\/criterika_prueba_[a-z0-9_]+$/.test(u.pathname) ||
    u.pathname !== '/' + process.env.DB_NAME ||
    u.hostname !== process.env.DB_HOST ||
    u.port !== process.env.DB_PORT ||
    u.username === process.env.DB_USER
  )
    throw new Error('Solo base local desechable y operador separado.');
  const pool = new Pool({ connectionString: value });
  try {
    const tables = (
      await pool.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='criterika'",
      )
    ).rows;
    if (tables.length !== 54) throw new Error('Esquema de prueba inesperado.');
    await pool.query(
      'TRUNCATE ' +
        tables
          .map(
            (row) => 'criterika."' + row.tablename.replaceAll('"', '""') + '"',
          )
          .join(',') +
        ' CASCADE',
    );
    await pool.query(readFileSync('database/fixtures/02_registro.sql', 'utf8'));
  } finally {
    await pool.end();
  }
}
