import { createHash, randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import {
  IdempotencyStore,
  type IdempotencyIdentity,
} from '../../src/database/idempotency-store.js';
import { PublicRegistrationIdempotency } from '../../src/database/public-registration-idempotency.js';
import { PLAYER_SESSION_TTL_MS } from '../../src/modules/security/session-lifetimes.js';
import {
  MAX_MARK_RETENTION_MS,
  MIN_MARK_RETENTION_MS,
  PostgresIdempotencyRetentionRepository,
} from '../../src/modules/system/repositories/idempotency-retention.repository.js';
import { PostgresSessionRetentionRepository } from '../../src/modules/system/repositories/session-retention.repository.js';

const { operator, player, at } = legalPublicationFixture();
const repository = new PostgresIdempotencyRetentionRepository();
const sessions = new PostgresSessionRetentionRepository();
const store = new IdempotencyStore(Buffer.alloc(32, 11), Buffer.alloc(32, 22));
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const maintenance = new TransactionRunner(operator);
const hour = 3_600_000;
const day = 24 * hour;
const keep = 30 * day;
const at0 = (offsetMs: number) => new Date(at.getTime() + offsetMs);
const context = () => ({
  tipo: 'MANTENIMIENTO' as const,
  requestId: randomUUID(),
  motivo: 'Prueba',
});

async function mark(options: {
  expiresAt: Date;
  response?: boolean;
  route?: string;
  session?: string;
  account?: string | null;
  publico?: boolean;
}): Promise<string> {
  const id = randomUUID();
  const created = new Date(options.expiresAt.getTime() - 24 * hour);
  await operator.query(
    `INSERT INTO criterika.controles_idempotencia
    (id,ambito_hash,metodo,ruta_normalizada,clave,cuenta_id,sesion_id,huella_solicitud,
     estado,respuesta_cifrada,codigo_http,creado_en,expira_en,ambito_publico)
    VALUES ($1,$2,'POST',$3,$4,$5,$6,$7,'CONFIRMADO',$8,201,$9,$10,$11)`,
    [
      id,
      Buffer.alloc(32, 3),
      options.route ?? '/levels/' + randomUUID() + '/attempts',
      randomUUID(),
      options.account === undefined ? player : options.account,
      options.session ?? null,
      Buffer.alloc(32, 4),
      options.response === false ? null : Buffer.alloc(40, 9),
      created,
      options.expiresAt,
      options.publico ?? false,
    ],
  );
  return id;
}

const retire = (limit = 50, now = at, retention = keep) =>
  maintenance.run(context(), (tx) =>
    repository.retireExpired(tx, now, limit, retention),
  );
const purgeMarks = (limit = 50, now = at) =>
  maintenance.run(context(), (tx) =>
    repository.purgeExpiredMarks(tx, now, limit),
  );
const live = async (id: string) =>
  (
    await operator.query(
      'SELECT 1 FROM criterika.controles_idempotencia WHERE id=$1',
      [id],
    )
  ).rowCount;
const marks = async () =>
  (
    await operator.query<{
      sujeto_hash: Buffer | null;
      conservar_hasta: Date | null;
      creada_en: Date;
      publica: boolean;
    }>(
      'SELECT sujeto_hash, conservar_hasta, creada_en, publica FROM criterika.marcas_idempotencia_vencida',
    )
  ).rows;

describe('retiro de claves de idempotencia vencidas', () => {
  it('sustituye la fila por una marca sin referencias y sin respuesta', async () => {
    const id = await mark({ expiresAt: at0(-hour) });
    expect(await retire()).toBe(1);
    expect(await live(id)).toBe(0);
    const rows = await marks();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.conservar_hasta?.getTime()).toBe(at0(keep).getTime());
    expect(rows[0]?.sujeto_hash?.toString('hex')).toBe(
      createHash('sha256').update(player).digest('hex'),
    );
    const columns = await operator.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema='criterika' AND table_name='marcas_idempotencia_vencida'`,
    );
    expect(columns.rows.map((c) => c.column_name).sort()).toEqual([
      'clave_version7',
      'conservar_hasta',
      'creada_en',
      'huella_solicitud',
      'marca_hash',
      'publica',
      'solicitud_vencio_en',
      'sujeto_hash',
    ]);
    const fks = await operator.query(
      `SELECT 1 FROM pg_constraint WHERE conrelid='criterika.marcas_idempotencia_vencida'::regclass AND contype='f'`,
    );
    expect(fks.rowCount).toBe(0);
  });

  it('no toca las vigentes y respeta la frontera exacta', async () => {
    const vigente = await mark({ expiresAt: at0(hour) });
    const frontera = await mark({ expiresAt: at });
    expect(await retire()).toBe(1);
    expect(await live(vigente)).toBe(1);
    expect(await live(frontera)).toBe(0);
  });

  it('cubre cualquier ruta, incluida la de registro y las filas sin cuenta', async () => {
    await mark({
      expiresAt: at0(-hour),
      route: '/api/v1/auth/registrations',
      account: null,
      publico: true,
    });
    await mark({ expiresAt: at0(-hour) });
    expect(await retire()).toBe(2);
    expect((await marks()).filter((m) => m.sujeto_hash === null)).toHaveLength(
      1,
    );
  });

  it('es repetible y respeta el tope de lote', async () => {
    for (let n = 0; n < 5; n += 1)
      await mark({ expiresAt: at0(-(n + 1) * hour) });
    expect(await retire(2)).toBe(2);
    expect(await retire(2)).toBe(2);
    expect(await retire(2)).toBe(1);
    expect(await retire(2)).toBe(0);
    expect(await marks()).toHaveLength(5);
  });

  it('rechaza lotes, fechas y retenciones inválidos', async () => {
    await expect(retire(0)).rejects.toBeInstanceOf(PersistenceInvariantError);
    await expect(retire(501)).rejects.toBeInstanceOf(PersistenceInvariantError);
    await expect(retire(10, new Date('x'))).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
    await expect(retire(10, at, 1000)).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
    await expect(retire(10, at, 29 * day)).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
    expect(MIN_MARK_RETENTION_MS).toBeGreaterThanOrEqual(PLAYER_SESSION_TTL_MS);
    expect(MIN_MARK_RETENTION_MS).toBeLessThanOrEqual(MAX_MARK_RETENTION_MS);
    await expect(retire(10, at, 31 * day)).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
  });

  it('elimina las marcas en la frontera de su propia retención', async () => {
    await mark({ expiresAt: at0(-hour) });
    await retire(10, at);
    expect(await purgeMarks(10, at0(keep - 1))).toBe(0);
    expect(await purgeMarks(10, at0(keep))).toBe(1);
    expect(await marks()).toHaveLength(0);
  });

  it('la cancelación de una cuenta elimina sus marcas y no las de otra', async () => {
    await mark({ expiresAt: at0(-hour) });
    await mark({ expiresAt: at0(-hour), account: null });
    await retire();
    const removed = await maintenance.run(context(), (tx) =>
      repository.deleteMarksOfAccount(tx, player),
    );
    expect(removed).toBe(1);
    expect(await marks()).toHaveLength(1);
  });
});

describe('sesiones y marcas retiradas', () => {
  it('una sesión que una clave vencida referenciaba deja de estar bloqueada', async () => {
    const sessionId = randomUUID();
    await operator.query(
      `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
       VALUES ($1,$2,$3,$4,$5)`,
      [sessionId, player, Buffer.alloc(32, 7), at0(-60 * day), at0(-40 * day)],
    );
    await mark({ expiresAt: at0(-39 * day), session: sessionId });
    const cutoff = at0(-10 * day);
    const blocked = () =>
      maintenance.run(context(), (tx) =>
        sessions.countBlockedByIdempotency(tx, cutoff),
      );
    expect(await blocked()).toBe(1);
    await retire(50, at0(-38 * day));
    expect(await blocked()).toBe(0);
    expect(
      await maintenance.run(context(), (tx) =>
        sessions.purgeInactiveSessions(tx, cutoff, 10),
      ),
    ).toBe(1);
    expect(await marks()).toHaveLength(1);
  });
});

describe('una clave retirada de un ámbito autenticado nunca vuelve a ser nueva', () => {
  let identity: IdempotencyIdentity;
  beforeEach(async () => {
    const sesionId = randomUUID();
    await operator.query(
      `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
       VALUES ($1,$2,$3,$4,$5)`,
      [sesionId, player, Buffer.alloc(32, 8), at0(-day), at0(30 * day)],
    );
    identity = {
      cuentaId: player,
      sesionId,
      metodo: 'POST',
      ruta: '/levels/' + randomUUID() + '/attempts',
      clave: randomUUID(),
    };
  });

  const claim = (body: unknown, now: Date) =>
    maintenance.run(context(), async (client) => {
      const result = await store.claim(client, identity, body, now);
      if (result.kind === 'NEW')
        await store.confirm(client, result.id, 201, { ok: true });
      return result.kind;
    });

  it('tras retirarla: misma solicitud vencida, otra distinta discrepa, ningún efecto nuevo', async () => {
    expect(await claim({ a: 1 }, at)).toBe('NEW');
    expect(await retire(50, at0(day))).toBe(1);
    expect(await claim({ a: 1 }, at0(2 * day))).toBe('EXPIRED');
    expect(await claim({ a: 2 }, at0(2 * day))).toBe('MISMATCH');
    const rows = await operator.query(
      'SELECT 1 FROM criterika.controles_idempotencia',
    );
    expect(rows.rowCount).toBe(0);
  });

  it('una carrera con el retiro (fila bloqueada por la purga) termina vencida, no nueva', async () => {
    expect(await claim({ a: 1 }, at)).toBe('NEW');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let retired!: () => void;
    const holding = new Promise<void>((resolve) => (retired = resolve));
    const purge = maintenance.run(context(), async (tx) => {
      await repository.retireExpired(tx, at0(day), 10, keep);
      retired();
      await gate;
    });
    await holding;
    const racing = claim({ a: 1 }, at0(2 * day));
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await purge;
    expect(await racing).toBe('EXPIRED');
    expect(
      (await operator.query('SELECT 1 FROM criterika.controles_idempotencia'))
        .rowCount,
    ).toBe(0);
  });
});

const FAR = 400 * day;

describe('almacén público: retiro finito después de la transición', () => {
  const publicStore = new PublicRegistrationIdempotency(
    Buffer.alloc(32, 11),
    Buffer.alloc(32, 22),
  );
  const intention = {
    key: randomUUID(),
    route: '/api/v1/auth/registrations',
  };
  const claim = (fingerprint: Buffer, now: Date) =>
    maintenance.run(context(), async (tx) => {
      const result = await publicStore.claim(
        tx,
        intention,
        fingerprint,
        () => now,
        () => Promise.resolve(true),
      );
      return result.kind;
    });
  const same = Buffer.alloc(32, 5);

  it('ciclo completo: reclamar, retirar, alcanzar el horizonte de purga e intentar de nuevo', async () => {
    expect(await claim(same, at)).toBe('NEW');
    expect(await retire(10, at0(2 * day))).toBe(1);
    const [stored] = await marks();
    expect(stored).toMatchObject({ publica: true, conservar_hasta: null });
    expect(await claim(same, at0(3 * day))).toBe('EXPIRED');
    expect(await claim(Buffer.alloc(32, 6), at0(3 * day))).toBe('MISMATCH');
    expect(await purgeMarks(50, at0(FAR))).toBe(1);
    expect(await marks()).toHaveLength(0);
    expect(await claim(same, at0(FAR + day))).toBe('EXPIRED');
    expect(await claim(Buffer.alloc(32, 6), at0(FAR + day))).toBe('EXPIRED');
    expect(
      (await operator.query('SELECT 1 FROM criterika.controles_idempotencia'))
        .rowCount,
    ).toBe(0);
  });

  it('la supresión de la cuenta sí elimina su marca pública', async () => {
    await mark({ expiresAt: at0(-hour), publico: true });
    await retire();
    expect(
      await maintenance.run(context(), (tx) =>
        repository.deleteMarksOfAccount(tx, player),
      ),
    ).toBe(1);
    expect(await marks()).toHaveLength(0);
  });
});

describe('ámbito autenticado: la marca cubre la vida útil de la sesión', () => {
  let identity: IdempotencyIdentity;
  let sessionExpires: Date;
  beforeEach(async () => {
    const sesionId = randomUUID();
    sessionExpires = at0(PLAYER_SESSION_TTL_MS - 2 * day);
    await operator.query(
      `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
       VALUES ($1,$2,$3,$4,$5)`,
      [sesionId, player, Buffer.alloc(32, 8), at0(-2 * day), sessionExpires],
    );
    identity = {
      cuentaId: player,
      sesionId,
      metodo: 'POST',
      ruta: '/levels/' + randomUUID() + '/attempts',
      clave: randomUUID(),
    };
  });
  const claim = (body: unknown, now: Date) =>
    maintenance.run(context(), async (client) => {
      const result = await store.claim(client, identity, body, now);
      if (result.kind === 'NEW')
        await store.confirm(client, result.id, 201, { ok: true });
      return result.kind;
    });

  it('con una retención menor que la sesión el repositorio se niega y la clave sigue protegida', async () => {
    expect(await claim({ a: 1 }, at)).toBe('NEW');
    await expect(retire(10, at0(day), 3_600_000)).rejects.toBeInstanceOf(
      PersistenceInvariantError,
    );
    expect(await retire(10, at0(day))).toBe(1);
    expect(await purgeMarks(10, at0(25 * hour))).toBe(0);
    expect(await claim({ a: 1 }, at0(26 * hour))).toBe('EXPIRED');
    expect(await claim({ a: 2 }, at0(26 * hour))).toBe('MISMATCH');
  });

  it('la purga solo ocurre cuando la sesión ya no puede presentar la clave', async () => {
    expect(await claim({ a: 1 }, at)).toBe('NEW');
    expect(await retire(10, at0(day))).toBe(1);
    const [stored] = await marks();
    const keepUntil = stored?.conservar_hasta as Date;
    expect(keepUntil.getTime()).toBeGreaterThanOrEqual(
      sessionExpires.getTime(),
    );
    expect(await purgeMarks(10, new Date(keepUntil.getTime() - 1))).toBe(0);
    expect(await claim({ a: 1 }, sessionExpires)).toBe('EXPIRED');
    expect(await purgeMarks(10, keepUntil)).toBe(1);
  });
});

describe('carrera entre el retiro y el claim, observada y no supuesta', () => {
  const waitForBlocked = async (): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { rows } = await operator.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_stat_activity
         WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
      );
      if (Number(rows[0]?.n) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('El claim nunca quedó bloqueado.');
  };
  let identity: IdempotencyIdentity;
  beforeEach(async () => {
    const sesionId = randomUUID();
    await operator.query(
      `INSERT INTO criterika.sesiones(id,cuenta_id,refresh_hash,creada_en,expira_en)
       VALUES ($1,$2,$3,$4,$5)`,
      [sesionId, player, Buffer.alloc(32, 8), at0(-day), at0(29 * day)],
    );
    identity = {
      cuentaId: player,
      sesionId,
      metodo: 'POST',
      ruta: '/levels/' + randomUUID() + '/attempts',
      clave: randomUUID(),
    };
    await maintenance.run(context(), async (client) => {
      const first = await store.claim(client, identity, { a: 1 }, at);
      if (first.kind !== 'NEW') throw new Error('Preparación inválida.');
      await store.confirm(client, first.id, 201, { ok: true });
    });
  });

  it('el retiro confirma después de que el claim quedó bloqueado: el claim termina vencido', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let retired!: () => void;
    const holding = new Promise<void>((resolve) => (retired = resolve));
    const purge = maintenance.run(context(), async (tx) => {
      await repository.retireExpired(tx, at0(2 * day), 10, keep);
      retired();
      await gate;
    });
    let racing: Promise<string> | undefined;
    try {
      await holding;
      racing = maintenance.run(context(), async (client) => {
        const result = await store.claim(
          client,
          identity,
          { a: 1 },
          at0(3 * day),
        );
        return result.kind;
      });
      await waitForBlocked();
    } finally {
      release();
    }
    await purge;
    expect(await racing).toBe('EXPIRED');
    expect(
      (await operator.query('SELECT 1 FROM criterika.controles_idempotencia'))
        .rowCount,
    ).toBe(0);
  });

  it('el claim sostiene la fila: el retiro la omite y la siguiente pasada la retira', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const claiming = maintenance.run(context(), async (client) => {
      const result = await store.claim(
        client,
        identity,
        { a: 1 },
        at0(3 * day),
      );
      held();
      await gate;
      return result.kind;
    });
    let skipped = -1;
    try {
      await holding;
      skipped = await retire(10, at0(3 * day));
    } finally {
      release();
    }
    expect(await claiming).toBe('EXPIRED');
    expect(skipped).toBe(0);
    expect(await retire(10, at0(3 * day))).toBe(1);
    expect(await marks()).toHaveLength(1);
  });
});
