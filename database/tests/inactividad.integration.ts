import { maintenanceFixturePool } from './helpers/maintenance-pool.js';
import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { InactivityWork } from '../../src/operations/inactivity/inactivity-work.js';
const { operator, player } = legalPublicationFixture(),
  runner = new TransactionRunner(maintenanceFixturePool());
const at = new Date('2028-11-29T12:00:00Z'),
  day = 86400000;
beforeEach(async () => {
  await operator.query(
    'TRUNCATE control_sql.bloqueos_conservacion,control_sql.trabajos_eliminacion,control_sql.avisos_inactividad',
  );
  await operator.query(
    "INSERT INTO criterika.estados_tareas(nombre,estado) VALUES('INACTIVIDAD','PENDIENTE')",
  );
  await operator.query(
    "UPDATE criterika.cuentas SET ultimo_uso_personal_en='2026-11-29T12:00:00Z',correo_confirmado_en='2026-11-29T12:00:00Z' WHERE id=$1",
    [player],
  );
});
it('exige 24 meses completos, SMTP aceptado y treinta días, sin reenviar avisos', async () => {
  const mail = { send: vi.fn().mockResolvedValue(undefined) },
    work = new InactivityWork(runner, mail);
  expect(await work.cycle(100, () => new Date(+at - 1))).toMatchObject({
    sent: 0,
    enqueued: 0,
  });
  expect(await work.cycle(100, () => at)).toMatchObject({
    sent: 1,
    enqueued: 0,
  });
  expect(
    await work.cycle(100, () => new Date(+at + 30 * day - 1)),
  ).toMatchObject({ sent: 0, enqueued: 0 });
  expect(await work.cycle(100, () => new Date(+at + 30 * day))).toMatchObject({
    sent: 0,
    enqueued: 1,
  });
  expect(mail.send).toHaveBeenCalledTimes(1);
  expect(
    (
      await operator.query(
        'SELECT count(*) FROM control_sql.trabajos_eliminacion',
      )
    ).rows[0].count,
  ).toBe('1');
});
it('el envío fallido no empieza el plazo y la nueva actividad cancela la eliminación', async () => {
  const mail = {
      send: vi
        .fn()
        .mockRejectedValueOnce(new Error('smtp'))
        .mockResolvedValue(undefined),
    },
    work = new InactivityWork(runner, mail);
  expect(await work.cycle(100, () => at)).toMatchObject({
    sent: 0,
    failures: ['INACTIVITY_NOTIFICATION_FAILED'],
  });
  expect(
    (
      await operator.query(
        'SELECT aviso_inactividad_en FROM criterika.cuentas WHERE id=$1',
        [player],
      )
    ).rows[0].aviso_inactividad_en,
  ).toBeNull();
  expect(await work.cycle(100, () => new Date(+at + day))).toMatchObject({
    sent: 1,
    enqueued: 0,
  });
  await operator.query(
    'UPDATE criterika.cuentas SET ultimo_uso_personal_en=$2,aviso_inactividad_en=NULL,eliminacion_inactividad_prevista_en=NULL WHERE id=$1',
    [player, new Date(+at + 20 * day)],
  );
  expect(await work.cycle(100, () => new Date(+at + 40 * day))).toMatchObject({
    enqueued: 0,
  });
  expect(
    (
      await operator.query(
        'SELECT count(*) FROM control_sql.trabajos_eliminacion',
      )
    ).rows[0].count,
  ).toBe('0');
});
it('revalida actividad después del envío sin contar un aviso obsoleto como plazo activo', async () => {
  const mail = {
    send: vi.fn(async () => {
      await operator.query(
        'UPDATE criterika.cuentas SET ultimo_uso_personal_en=$2 WHERE id=$1',
        [player, new Date(+at + 1000)],
      );
    }),
  };
  await new InactivityWork(runner, mail).cycle(100, () => at);
  expect(
    (
      await operator.query(
        'SELECT aviso_inactividad_en FROM criterika.cuentas WHERE id=$1',
        [player],
      )
    ).rows[0].aviso_inactividad_en,
  ).toBeNull();
});
it('la rotación de refresh no cuenta como uso personal; un login nuevo sí', async () => {
  const sid = randomUUID();
  await operator.query(
    "INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en) VALUES($1,$2,$3,now(),now()+interval '1 day')",
    [sid, player, Buffer.alloc(32, 6)],
  );
  const activity = (
    await operator.query(
      'SELECT ultimo_uso_personal_en FROM criterika.cuentas WHERE id=$1',
      [player],
    )
  ).rows[0].ultimo_uso_personal_en;
  expect(+activity).toBeGreaterThan(+new Date('2026-11-29T12:00:00Z'));
  await operator.query(
    'UPDATE criterika.sesiones SET refresh_hash=$2 WHERE id=$1',
    [sid, Buffer.alloc(32, 7)],
  );
  expect(
    (
      await operator.query(
        'SELECT ultimo_uso_personal_en FROM criterika.cuentas WHERE id=$1',
        [player],
      )
    ).rows[0].ultimo_uso_personal_en,
  ).toEqual(activity);
});
it('una vuelta del titular confirmada durante la espera de bloqueo impide encolar la eliminación', async () => {
  const { waitForBlockedBy } = await import('./helpers/observed-blocker.js');
  const work = new InactivityWork(runner, {
    send: vi.fn().mockResolvedValue(undefined),
  });
  await work.cycle(100, () => at);
  const blocker = await operator.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      'UPDATE criterika.cuentas SET ultimo_uso_personal_en=$2 WHERE id=$1',
      [player, new Date(+at + 20 * day)],
    );
    pending = work.cycle(100, () => new Date(+at + 31 * day));
    void pending.catch(() => {});
    await waitForBlockedBy(
      operator,
      Number(
        (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
      ),
    );
    await blocker.query('COMMIT');
    expect(await pending).toMatchObject({ enqueued: 0 });
    expect(
      (
        await operator.query(
          'SELECT count(*) FROM control_sql.trabajos_eliminacion',
        )
      ).rows[0].count,
    ).toBe('0');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await pending?.catch(() => {});
  }
});
