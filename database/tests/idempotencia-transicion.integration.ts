import { randomUUID } from 'node:crypto';
import { createIdempotencyKey } from '../../src/database/idempotency-key.js';
import { PublicRegistrationIdempotency } from '../../src/database/public-registration-idempotency.js';
import { PostgresIdempotencyRetentionRepository } from '../../src/modules/system/repositories/idempotency-retention.repository.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
const { operator } = legalPublicationFixture();
const runner = new TransactionRunner(operator);
const store = new PublicRegistrationIdempotency(
  Buffer.alloc(32, 11),
  Buffer.alloc(32, 22),
);
const retention = new PostgresIdempotencyRetentionRepository();
const day = 86400000;
const context = () => ({
  tipo: 'MANTENIMIENTO' as const,
  requestId: randomUUID(),
  motivo: 'Prueba de transición.',
});
const claim = (key: string, at: Date) =>
  runner.run(context(), (tx) =>
    store.claim(
      tx,
      { key, route: '/api/v1/admin/auth/challenges' },
      Buffer.alloc(32, 9),
      () => at,
      async () => true,
    ),
  );
async function policy() {
  return (
    await operator.query<{ activado_en: Date; legado_hasta: Date }>(
      'SELECT * FROM control_sql.protocolo_idempotencia WHERE unico',
    )
  ).rows[0]!;
}
it('una clave v7 no vuelve a ser nueva aunque ya no exista su marca', async () => {
  const at = (await policy()).activado_en;
  const key = createIdempotencyKey(+at);
  expect((await claim(key, at)).kind).toBe('NEW');
  await runner.run(context(), (tx) =>
    retention.retireExpired(tx, new Date(+at + day), 10, 30 * day),
  );
  await runner.run(context(), (tx) =>
    retention.purgeExpiredMarks(tx, new Date(+at + 32 * day), 10),
  );
  expect(
    (
      await operator.query(
        'SELECT count(*) FROM criterika.marcas_idempotencia_vencida',
      )
    ).rows[0].count,
  ).toBe('0');
  expect((await claim(key, new Date(+at + 33 * day))).kind).toBe('EXPIRED');
});
it('admite UUID antiguo en transición pero lo rechaza sin fila al terminar', async () => {
  const p = await policy();
  expect((await claim(randomUUID(), new Date(+p.legado_hasta - 1))).kind).toBe(
    'NEW',
  );
  expect((await claim(randomUUID(), p.legado_hasta)).kind).toBe('EXPIRED');
  expect((await policy()).legado_hasta).toEqual(p.legado_hasta);
});
it('tras el corte permite una intención v7 nueva sin admitir las del formato antiguo', async () => {
  const at = new Date(+(await policy()).legado_hasta + day);
  expect((await claim(createIdempotencyKey(+at), at)).kind).toBe('NEW');
  expect((await claim(randomUUID(), at)).kind).toBe('EXPIRED');
});
it('el login SQL de aplicación no puede reiniciar el plazo de transición', async () => {
  const tx = await operator.connect();
  try {
    await tx.query('BEGIN');
    await tx.query('SET LOCAL ROLE criterika_app');
    await expect(
      tx.query(
        "UPDATE control_sql.protocolo_idempotencia SET legado_hasta=legado_hasta+interval '30 days'",
      ),
    ).rejects.toMatchObject({ code: '42501' });
  } finally {
    await tx.query('ROLLBACK');
    tx.release();
  }
});
it('revalida la fecha v7 después de esperar la fila de idempotencia', async () => {
  const at = (await policy()).activado_en;
  const key = createIdempotencyKey(+at);
  expect((await claim(key, at)).kind).toBe('NEW');
  const held = await operator.connect();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pid = 0;
  let now = new Date(+at + day - 1);
  let pending: Promise<{ kind: string }> | undefined;
  try {
    await held.query('BEGIN');
    await held.query(
      'SELECT id FROM criterika.controles_idempotencia WHERE clave=$1 FOR UPDATE',
      [key],
    );
    pending = runner.run(context(), async (tx) => {
      pid = (await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      return store.claim(
        tx,
        { key, route: '/api/v1/admin/auth/challenges' },
        Buffer.alloc(32, 9),
        () => now,
        async () => true,
      );
    });
    const deadline = performance.now() + 2000;
    let blocked = false;
    while (performance.now() < deadline) {
      if (
        pid &&
        (
          await operator.query(
            'SELECT cardinality(pg_blocking_pids($1))>0 AS blocked',
            [pid],
          )
        ).rows[0].blocked
      ) {
        blocked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(blocked).toBe(true);
    now = new Date(+at + day);
  } finally {
    release();
    await gate;
    await held.query('ROLLBACK');
    held.release();
  }
  expect((await pending)?.kind).toBe('EXPIRED');
});
