/** Operator-only smoke test. Never import this file from the API or workers.
 * Complements a native RDS restore with a scoped logical fixture round trip.
 * Its signed, single-writer test ledger is a private local file, NOT the live ledger.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  writeFile,
  rename,
  rm,
  chmod,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

export const fixtureAccount = 'c8656d59-7af4-48c7-b7f7-5d811e0ff6ce';
export const fixturePrefix = `privacy/restore-tests/${fixtureAccount}/`;
export const fixtureKey = fixturePrefix + 'avatar.png';
export const fixtureBody = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64',
);
const sha = (body) => createHash('sha256').update(body).digest('hex');

/** A single process owns this private directory; never a production CAS adapter. */
export class ProbeLedgerFile {
  constructor(path) {
    this.path = path;
  }
  async get() {
    const body = await readFile(this.path);
    return { body, etag: sha(body) };
  }
  async put(_key, body, condition) {
    if ('create' in condition) {
      await writeFile(this.path, body, { flag: 'wx', mode: 0o600 });
    } else {
      assert.equal((await this.get()).etag, condition.etag);
      const temporary = this.path + '.next';
      await writeFile(temporary, body, { mode: 0o600 });
      await rename(temporary, this.path);
    }
  }
}

async function rejected(work, code) {
  await assert.rejects(
    work,
    (error) => error?.code === code || error?.message === code,
  );
}

/** SQL stays real in local integration tests; only the AWS object boundary is replaced. */
export async function exercise({
  operator,
  pool,
  runner,
  storage,
  store,
  directory,
  installation,
  resourceId,
  modules,
  progress = () => {},
}) {
  const {
    SignedDeletionLedger,
    RestorePrivacy,
    assertPrivacyReady,
    eraseAccountObjects,
    eraseAccount,
    maintenanceContext,
  } = modules;
  const baseline = (
    await operator.query(
      'SELECT id,md5(row_to_json(c)::text) AS fingerprint FROM criterika.cuentas c ORDER BY id',
    )
  ).rows;
  assert(
    !baseline.some((row) => row.id === fixtureAccount),
    'FIXTURE_ALREADY_EXISTS',
  );
  const ledger = new SignedDeletionLedger(store, randomBytes(32), installation);
  await ledger.initialize();
  const file = randomUUID();
  const control = randomUUID();
  const record = {
    id: control,
    accountId: fixtureAccount,
    registeredAt: new Date().toISOString(),
    purgedAt: null,
  };
  // Gate remains closed until this fixture has been fully removed.
  await pool.query(
    "UPDATE control_sql.puerta_restauracion SET estado='BLOQUEADA',verificada_en=NULL WHERE singleton",
  );
  progress('CREAR_CUENTA_FICTICIA');
  await operator.query('BEGIN');
  try {
    const context = maintenanceContext();
    await operator.query(
      "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,$1,$2)",
      [context.requestId, 'Ensayo aislado con datos ficticios.'],
    );
    await operator.query(
      `INSERT INTO criterika.cuentas(id,rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos,fecha_nacimiento)
      VALUES($1,'JUGADOR',$2,$2,$3,'Ensayo ficticio','Restauración','2000-01-01')`,
      [
        fixtureAccount,
        `restore-${fixtureAccount}@example.invalid`,
        '$argon2id$FICTICIO_NO_AUTENTICABLE',
      ],
    );
    await operator.query(
      'INSERT INTO criterika.estados_jugador(cuenta_id) VALUES($1)',
      [fixtureAccount],
    );
    await operator.query(
      `INSERT INTO criterika.archivos(id,clave_objeto,uso,propietario_cuenta_id,tipo_contenido,bytes,sha256,estado)
      VALUES($1,$2,'AVATAR',$3,'image/png',$4,$5,'ACTIVO')`,
      [
        file,
        fixtureKey,
        fixtureAccount,
        fixtureBody.length,
        Buffer.from(sha(fixtureBody), 'hex'),
      ],
    );
    await operator.query('COMMIT');
  } catch (error) {
    await operator.query('ROLLBACK');
    throw error;
  }
  const backup = [];
  for (const [table, column] of [
    ['cuentas', 'id'],
    ['estados_jugador', 'cuenta_id'],
    ['archivos', 'propietario_cuenta_id'],
  ]) {
    const { rows } = await operator.query(
      `SELECT row_to_json(t) AS dato FROM criterika.${table} t WHERE ${column}=$1`,
      [fixtureAccount],
    );
    assert.equal(rows.length, 1);
    backup.push({ table, data: rows[0].dato });
  }
  await writeFile(
    join(directory, 'fixture-backup.json'),
    JSON.stringify(backup),
    { mode: 0o600 },
  );
  const snapshotAt = new Date();
  await ledger.record(record);
  progress('ELIMINAR_CUENTA_Y_ARCHIVO');
  await runner.run(maintenanceContext(), (tx) =>
    tx.query(
      "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
      [fixtureAccount],
    ),
  );
  assert.equal(
    await eraseAccountObjects(runner, storage, fixtureAccount),
    true,
  );
  await runner.run(maintenanceContext(), (tx) =>
    eraseAccount(tx, fixtureAccount, new Date()),
  );
  assert.equal(
    (
      await pool.query('SELECT 1 FROM criterika.cuentas WHERE id=$1', [
        fixtureAccount,
      ])
    ).rowCount,
    0,
  );
  assert.equal(await storage.delete(fixtureKey), 'ABSENT');
  record.purgedAt = new Date().toISOString();
  await ledger.record(record);

  progress('RECUPERAR_COPIA_LOGICA_FICTICIA');
  await operator.query('BEGIN');
  try {
    await operator.query(
      "SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,$1,$2)",
      [randomUUID(), 'Recuperación lógica exclusiva del fixture.'],
    );
    for (const row of JSON.parse(
      await readFile(join(directory, 'fixture-backup.json'), 'utf8'),
    )) {
      assert(['cuentas', 'estados_jugador', 'archivos'].includes(row.table));
      assert.equal(
        row.table === 'cuentas'
          ? row.data.id
          : row.table === 'archivos'
            ? row.data.propietario_cuenta_id
            : row.data.cuenta_id,
        fixtureAccount,
      );
      await operator.query(
        `INSERT INTO criterika.${row.table} SELECT (json_populate_record(NULL::criterika.${row.table},$1::json)).*`,
        [JSON.stringify(row.data)],
      );
    }
    await operator.query('COMMIT');
  } catch (error) {
    await operator.query('ROLLBACK');
    throw error;
  }
  assert.equal(
    (
      await pool.query('SELECT 1 FROM criterika.cuentas WHERE id=$1', [
        fixtureAccount,
      ])
    ).rowCount,
    1,
  );
  await rejected(
    () => assertPrivacyReady(runner, ledger, resourceId),
    'RESTORE_GATE_CLOSED',
  );
  progress('REAPLICAR_EXCLUSION');
  const restore = new RestorePrivacy(runner, ledger, storage, resourceId);
  const restored = await restore.apply(snapshotAt);
  assert.equal(restored.status, 'RESTORE_VERIFIED');
  assert.equal(restored.excluded, 1);
  assert.equal(
    (
      await pool.query('SELECT 1 FROM criterika.cuentas WHERE id=$1', [
        fixtureAccount,
      ])
    ).rowCount,
    0,
  );
  assert.equal(
    (await pool.query('SELECT 1 FROM criterika.archivos WHERE id=$1', [file]))
      .rowCount,
    0,
  );
  assert.equal(await storage.delete(fixtureKey), 'ABSENT');
  await assertPrivacyReady(runner, ledger, resourceId);
  const evidence = async () =>
    (
      await pool.query(
        'SELECT purga_confirmada_en,expira_en FROM criterika.controles_eliminacion WHERE id=$1',
        [control],
      )
    ).rows;
  const dates = await evidence();
  await restore.apply(snapshotAt);
  assert.deepEqual(await evidence(), dates);
  await rejected(
    () => assertPrivacyReady(runner, ledger, resourceId + '-incorrecto'),
    'RESTORE_GATE_CLOSED',
  );

  progress('RECHAZAR_REGISTRO_ALTERADO_Y_AUSENTE');
  const original = await readFile(store.path);
  const envelope = JSON.parse(original);
  const mac = Buffer.from(envelope.mac, 'base64');
  mac[0] ^= 1;
  envelope.mac = mac.toString('base64');
  try {
    await writeFile(store.path, JSON.stringify(envelope), { mode: 0o600 });
    await rejected(() => restore.apply(snapshotAt), 'LEDGER_SIGNATURE_INVALID');
    assert.equal(
      (await pool.query('SELECT estado FROM control_sql.puerta_restauracion'))
        .rows[0].estado,
      'BLOQUEADA',
    );
    await rm(store.path);
    await rejected(() => restore.apply(snapshotAt), 'ENOENT');
    assert.equal(
      (await pool.query('SELECT estado FROM control_sql.puerta_restauracion'))
        .rows[0].estado,
      'BLOQUEADA',
    );
  } finally {
    await writeFile(store.path, original, { mode: 0o600 });
  }
  assert.deepEqual(
    (
      await operator.query(
        'SELECT id,md5(row_to_json(c)::text) AS fingerprint FROM criterika.cuentas c ORDER BY id',
      )
    ).rows,
    baseline,
  );
  return {
    status: 'RESTORE_EXCLUSION_PROBE_OK',
    excluded: 1,
    logicalFixtureRecovered: true,
    accountAbsent: true,
    objectVersionsAbsent: true,
    retryPreservesDates: true,
    wrongResourceRejected: true,
    alteredLedgerRejected: true,
    missingLedgerRejected: true,
    otherAccountsUnchanged: true,
    productionLedgerModified: false,
    ledger: 'SIGNED_LOCAL_TEST_FILE',
    gate: 'BLOQUEADA',
  };
}

async function main() {
  const release = '/opt/criterika/current';
  const load = (relative) =>
    import(pathToFileURL(join(release, 'dist', relative)).href);
  const env = process.env;
  assert.equal(env.PRIVACY_RUNNING_DB_INSTANCE_ID, 'criterika-restore-ensayo');
  assert.equal(
    env.DB_HOST,
    'criterika-restore-ensayo.c1cocci6mnqg.mx-central-1.rds.amazonaws.com',
  );
  assert.equal(env.DB_TLS_MODE, 'verify-full');
  assert.notEqual(
    env.PRIVACY_RUNNING_DB_INSTANCE_ID,
    env.PRIVACY_RDS_INSTANCE_ID,
  );
  const { AwsCli } = await load('infrastructure/storage/aws-cli.js');
  const { S3ObjectStorage } = await load(
    'infrastructure/storage/s3-object-storage.js',
  );
  const { S3PrivateDocuments } = await load(
    'infrastructure/storage/s3-private-documents.js',
  );
  const aws = new AwsCli(env.AWS_REGION);
  const target = (
    await aws.call('rds', 'describe-db-instances', [
      '--db-instance-identifier',
      env.PRIVACY_RUNNING_DB_INSTANCE_ID,
    ])
  ).DBInstances?.[0];
  assert.equal(target?.PubliclyAccessible, false);
  assert.equal(target?.StorageEncrypted, true);
  assert.equal(target?.Endpoint?.Address, env.DB_HOST);
  assert(target?.DbiResourceId);
  const documents = new S3PrivateDocuments(
    aws,
    env.PRIVACY_S3_BUCKET,
    fixturePrefix,
  );
  await documents.assertPrivate();
  assert.deepEqual((await documents.get(fixtureKey)).body, fixtureBody);
  const storage = new S3ObjectStorage(
    aws,
    env.PRIVACY_S3_BUCKET,
    fixturePrefix,
  );
  const { purgeSettings } = await load(
    'operations/maintenance/purge-settings.js',
  );
  const { createMaintenancePool, assertMaintenanceRole } = await load(
    'operations/maintenance/purge-worker.js',
  );
  const { postgresPoolOptions } = await load('database/postgres.pool.js');
  const { TransactionRunner } = await load('database/transaction-runner.js');
  const { hiddenInput } = await load('operations/hidden-input.js');
  const require = createRequire(join(release, 'package.json'));
  const { Pool } = require('pg');
  const settings = purgeSettings(env).database;
  const pool = createMaintenancePool(settings);
  let operator, directory;
  let stage = 'PREPARAR';
  try {
    await assertMaintenanceRole(pool);
    const gate = (
      await pool.query(
        'SELECT instalacion_id FROM control_sql.puerta_restauracion',
      )
    ).rows[0];
    assert.equal(gate?.instalacion_id, env.PRIVACY_INSTALLATION_ID);
    let password = await hiddenInput(
      'Contraseña maestra de la COPIA de ensayo: ',
    );
    operator = new Pool({
      ...postgresPoolOptions(settings),
      user: 'postgres',
      password,
      max: 1,
      options: '-c timezone=UTC -c role=criterika_owner',
    });
    password = '';
    operator.on('error', () =>
      console.error('PROBE_OPERATOR_CONNECTION_ERROR'),
    );
    await operator.query('SELECT 1');
    directory = await mkdtemp(join(tmpdir(), 'criterika-restore-probe-'));
    await chmod(directory, 0o700);
    const modules = {
      ...(await load('operations/backups/deletion-ledger.js')),
      ...(await load('operations/backups/restore-privacy.js')),
      ...(await load('operations/privacy/deletion-work.js')),
      ...(await load('operations/privacy/account-erasure.js')),
    };
    const { withMaintenanceLease } = await load(
      'operations/maintenance/maintenance-lease.js',
    );
    const result = await withMaintenanceLease(pool, () =>
      exercise({
        operator,
        pool,
        runner: new TransactionRunner(pool),
        storage,
        store: new ProbeLedgerFile(join(directory, 'ledger.json')),
        directory,
        installation: gate.instalacion_id,
        resourceId: target.DbiResourceId,
        modules,
        progress: (value) => {
          stage = value;
          console.log(JSON.stringify({ paso: value }));
        },
      }),
    );
    console.log(JSON.stringify(result));
    if (result.status !== 'RESTORE_EXCLUSION_PROBE_OK') process.exitCode = 2;
  } catch (error) {
    console.error(
      JSON.stringify({
        status: 'error',
        paso: stage,
        code: error.code || 'RESTORE_PROBE_FAILED',
      }),
    );
    process.exitCode = 1;
  } finally {
    // A test ledger can NEVER authorize opening this clone to ordinary access.
    await pool.query(
      "UPDATE control_sql.puerta_restauracion SET estado='BLOQUEADA',verificada_en=NULL WHERE singleton",
    );
    await operator?.end();
    await pool.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    console.error(
      JSON.stringify({
        status: 'error',
        code: error.code || 'RESTORE_PROBE_PREFLIGHT_FAILED',
      }),
    );
    process.exitCode = 1;
  });
}
