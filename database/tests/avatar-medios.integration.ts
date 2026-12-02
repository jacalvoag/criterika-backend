import { createHash, randomUUID } from 'node:crypto';
import { playerPersistenceFixture } from './helpers/player-persistence.fixture.js';
import { PostgresFileDeletionRepository } from '../../src/modules/system/repositories/file-deletion.repository.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PostgresPlayerMediaRepository } from '../../src/modules/media/repositories/player-media.repository.js';
import { PostgresAdminMediaRepository } from '../../src/modules/media/repositories/admin-media.repository.js';
import { FileDeletionService } from '../../src/modules/system/file-deletion.service.js';
import type { ObjectStorage } from '../../src/modules/system/object-storage.port.js';
import type { PoolClient } from 'pg';

const h = playerPersistenceFixture();
const media = new PostgresPlayerMediaRepository();
const adminMedia = new PostgresAdminMediaRepository();
const deletion = new PostgresFileDeletionRepository();
const maintenance = new TransactionRunner(h.operator);
const minute = 60_000;
const CARD = '00000000-0000-4000-8000-000000006000';
const BASE_IMAGE = '00000000-0000-4000-8000-000000005000';
const STAGE_ONE_IMAGE = '00000000-0000-4000-8000-000000005001';
const STAGE_TWO_IMAGE = '00000000-0000-4000-8000-000000005002';

function upload(bytes = randomUUID()) {
  return {
    objectKey: `privacy/media/avatar/${randomUUID()}`,
    contentType: 'image/png' as const,
    bytes: 1234,
    width: 64,
    height: 48,
    sha256: createHash('sha256').update(bytes).digest(),
  };
}

const row = async (id: string) =>
  (
    await h.operator.query<{
      estado: string;
      eliminar_despues_de: Date | null;
      propietario_cuenta_id: string;
    }>(
      'SELECT estado,eliminar_despues_de,propietario_cuenta_id FROM criterika.archivos WHERE id=$1',
      [id],
    )
  ).rows[0];
const account = async (id = h.player) =>
  (
    await h.operator.query<{ avatar: string | null; version: string }>(
      'SELECT avatar_archivo_id AS avatar,version::text FROM criterika.cuentas WHERE id=$1',
      [id],
    )
  ).rows[0];

async function stagedAvatar(owner = h.player) {
  return h.own((tx) => media.stageAvatar(tx, owner, upload()), owner);
}

describe('avatar del jugador en archivos y cuentas', () => {
  it('reserva el archivo como REGISTRADO sin vencimiento y sin tocar la cuenta', async () => {
    const before = await account();
    const staged = await stagedAvatar();
    expect(staged).toMatchObject({
      tipoContenido: 'image/png',
      bytes: 1234,
      ancho: 64,
      alto: 48,
    });
    expect(staged.creadoEn).toMatch(/Z$/);
    expect(await row(staged.id)).toMatchObject({
      estado: 'REGISTRADO',
      eliminar_despues_de: null,
      propietario_cuenta_id: h.player,
    });
    expect(await account()).toEqual(before);
  });

  it('bloquea solo su propia reserva vigente y el abandono no toca un avatar confirmado', async () => {
    const staged = await stagedAvatar();
    const key = (
      await h.operator.query<{ k: string }>(
        'SELECT clave_objeto AS k FROM criterika.archivos WHERE id=$1',
        [staged.id],
      )
    ).rows[0].k;
    const lock = (owner: string, objectKey = key) =>
      h.own(
        (tx) => media.lockReservation(tx, owner, staged.id, objectKey),
        owner,
      );
    expect(await lock(h.player)).toBe(true);
    expect(await lock(h.other)).toBe(false);
    expect(await lock(h.player, 'privacy/media/avatar/otra')).toBe(false);
    const now = new Date();
    await h.own((tx) => media.activateAvatar(tx, h.player, staged.id, now));
    await h.own((tx) =>
      media.abandonAvatar(tx, h.player, staged.id, new Date(0)),
    );
    expect((await row(staged.id)).estado).toBe('ACTIVO');
    expect(await lock(h.player)).toBe(false);
    const other = await stagedAvatar();
    await h.own((tx) => media.abandonAvatar(tx, h.player, other.id, now));
    expect(await row(other.id)).toMatchObject({
      estado: 'PENDIENTE_BORRADO',
      eliminar_despues_de: now,
    });
  });

  it('activa el nuevo, sube la versión del perfil y retira el anterior para limpieza', async () => {
    const first = await stagedAvatar();
    const now = new Date();
    expect(
      await h.own((tx) => media.activateAvatar(tx, h.player, first.id, now)),
    ).toBe('ACTIVATED');
    const afterFirst = await account();
    expect(afterFirst.avatar).toBe(first.id);
    expect(await row(first.id)).toMatchObject({
      estado: 'ACTIVO',
      eliminar_despues_de: null,
    });
    const second = await stagedAvatar();
    await h.own((tx) => media.activateAvatar(tx, h.player, second.id, now));
    const afterSecond = await account();
    expect(afterSecond.avatar).toBe(second.id);
    expect(BigInt(afterSecond.version)).toBe(BigInt(afterFirst.version) + 1n);
    const retired = await row(first.id);
    expect(retired.estado).toBe('PENDIENTE_BORRADO');
    expect(retired.eliminar_despues_de?.getTime()).toBe(now.getTime());
  });

  it('no activa un archivo ajeno, abandonado o ya activo', async () => {
    const foreign = await stagedAvatar(h.other);
    const now = new Date();
    expect(
      await h.own((tx) => media.activateAvatar(tx, h.player, foreign.id, now)),
    ).toBe('GONE');
    const abandoned = await stagedAvatar();
    await h.own((tx) => media.abandonAvatar(tx, h.player, abandoned.id, now));
    expect(
      await h.own((tx) =>
        media.activateAvatar(tx, h.player, abandoned.id, now),
      ),
    ).toBe('GONE');
    const staged = await stagedAvatar();
    await h.own((tx) => media.activateAvatar(tx, h.player, staged.id, now));
    expect(
      await h.own((tx) => media.activateAvatar(tx, h.player, staged.id, now)),
    ).toBe('GONE');
    expect((await account(h.other)).avatar).toBeNull();
  });

  it('retirar deja la cuenta sin avatar y es repetible', async () => {
    const staged = await stagedAvatar();
    const now = new Date();
    await h.own((tx) => media.activateAvatar(tx, h.player, staged.id, now));
    const before = await account();
    expect(await h.own((tx) => media.removeAvatar(tx, h.player, now))).toBe(
      true,
    );
    const after = await account();
    expect(after.avatar).toBeNull();
    expect(BigInt(after.version)).toBe(BigInt(before.version) + 1n);
    expect((await row(staged.id)).estado).toBe('PENDIENTE_BORRADO');
    expect(await h.own((tx) => media.removeAvatar(tx, h.player, now))).toBe(
      false,
    );
    expect((await account()).version).toBe(after.version);
  });

  it('el worker de purga borra avatares retirados o abandonados, nunca el vigente ni una reserva en curso', async () => {
    const abandoned = await stagedAvatar();
    await h.own((tx) =>
      media.abandonAvatar(
        tx,
        h.player,
        abandoned.id,
        new Date(Date.now() - 2 * 60 * minute),
      ),
    );
    const uploading = await stagedAvatar();
    const current = await stagedAvatar();
    const old = await stagedAvatar();
    const now = new Date();
    await h.own((tx) => media.activateAvatar(tx, h.player, old.id, now));
    await h.own((tx) => media.activateAvatar(tx, h.player, current.id, now));
    // A forced inconsistency: even pending, the referenced avatar is never due.
    await h.operator.query(
      `BEGIN; SELECT criterika.establecer_contexto('MANTENIMIENTO',NULL,gen_random_uuid(),'Prueba');
       UPDATE criterika.archivos SET estado='PENDIENTE_BORRADO',eliminar_despues_de=now()-interval '1 hour' WHERE id='${current.id}'; COMMIT;`,
    );
    const due = await maintenance.run(
      { tipo: 'MANTENIMIENTO', requestId: randomUUID(), motivo: 'Prueba' },
      (tx) => deletion.listDue(tx, new Date(now.getTime() + minute), 50),
    );
    const ids = due.map((file) => file.id);
    expect(ids).toEqual(expect.arrayContaining([abandoned.id, old.id]));
    expect(ids).not.toContain(current.id);
    expect(ids).not.toContain(uploading.id);
  });

  it('un ciclo borra a la vez un medio administrativo y un avatar no vigente, y conserva lo referenciado', async () => {
    const now = new Date();
    const run = <T>(work: (tx: PoolClient) => Promise<T>) =>
      maintenance.run(
        { tipo: 'MANTENIMIENTO', requestId: randomUUID(), motivo: 'Prueba' },
        work,
      );
    // Content media without references, scheduled by the administrative path.
    const content = randomUUID();
    await run((tx) =>
      tx.query(
        `INSERT INTO criterika.archivos
         (id,clave_objeto,uso,tipo_contenido,bytes,sha256,estado)
         VALUES ($1,$2,'CARTA_BASE','image/png',1000,$3,'ACTIVO')`,
        [content, `privacy/media/content/${content}`, Buffer.alloc(32, 9)],
      ),
    );
    await run(async (tx) => {
      expect(await adminMedia.lockDeletable(tx, content)).toBe(true);
      expect(await adminMedia.isReferenced(tx, content)).toBe(false);
      await adminMedia.scheduleDeletion(tx, content, now);
    });
    // A replaced avatar: the account now points to `current`.
    const old = await stagedAvatar();
    const current = await stagedAvatar();
    await h.own((tx) => media.activateAvatar(tx, h.player, old.id, now));
    await h.own((tx) => media.activateAvatar(tx, h.player, current.id, now));
    const keys = new Map(
      (
        await h.operator.query<{ id: string; clave_objeto: string }>(
          'SELECT id,clave_objeto FROM criterika.archivos WHERE id = ANY($1::uuid[])',
          [[content, old.id, current.id, BASE_IMAGE]],
        )
      ).rows.map((r) => [r.id, r.clave_objeto]),
    );
    const deleted: string[] = [];
    const storage: ObjectStorage = {
      delete: (key) => {
        deleted.push(key);
        return Promise.resolve('DELETED');
      },
    };
    const service = new FileDeletionService(maintenance, deletion, storage);
    const result = await service.cycle(
      50,
      () => new Date(now.getTime() + 10 * minute),
    );
    expect(result).toMatchObject({ partial: false, failures: [] });
    expect(deleted).toEqual(
      expect.arrayContaining([keys.get(content), keys.get(old.id)]),
    );
    expect(deleted).not.toContain(keys.get(current.id));
    expect(deleted).not.toContain(keys.get(BASE_IMAGE));
    expect((await row(content)).estado).toBe('BORRADO');
    expect((await row(old.id)).estado).toBe('BORRADO');
    expect((await row(current.id)).estado).toBe('ACTIVO');
    expect((await row(BASE_IMAGE)).estado).toBe('ACTIVO');
    expect((await account()).avatar).toBe(current.id);
  });
});

describe('lectura autorizada de medios', () => {
  const readable = (id: string, actor = h.player) =>
    h.own((tx) => media.findReadable(tx, actor, id), actor);

  it('el avatar vigente solo lo lee su dueño', async () => {
    const staged = await stagedAvatar();
    expect(await readable(staged.id)).toBeNull();
    await h.own((tx) =>
      media.activateAvatar(tx, h.player, staged.id, new Date()),
    );
    expect(await readable(staged.id)).toMatchObject({
      contentType: 'image/png',
      bytes: 1234,
    });
    expect(await readable(staged.id, h.other)).toBeNull();
    await h.own((tx) => media.removeAvatar(tx, h.player, new Date()));
    expect(await readable(staged.id)).toBeNull();
  });

  it('imagen base y de etapa solo cuando la carta o la etapa fueron obtenidas', async () => {
    expect(await readable(BASE_IMAGE)).toBeNull();
    expect(await readable(STAGE_ONE_IMAGE)).toBeNull();
    await h.operator.query(
      `BEGIN; SET LOCAL session_replication_role=replica;
       INSERT INTO criterika.cartas_obtenidas(jugador_id,carta_id,aprobacion_origen_id) VALUES('${h.player}','${CARD}',gen_random_uuid());
       INSERT INTO criterika.evoluciones_obtenidas(jugador_id,carta_obtenida_id,carta_id,numero_etapa,gemas_gastadas)
         SELECT '${h.player}',id,'${CARD}',1,150 FROM criterika.cartas_obtenidas WHERE jugador_id='${h.player}';
       COMMIT;`,
    );
    expect(await readable(BASE_IMAGE)).toMatchObject({
      objectKey: 'fixtures/carta-0.png',
    });
    expect(await readable(STAGE_ONE_IMAGE)).not.toBeNull();
    expect(await readable(STAGE_TWO_IMAGE)).toBeNull();
    expect(await readable(BASE_IMAGE, h.other)).toBeNull();
  });

  it('un identificador inexistente no revela nada', async () => {
    expect(await readable(randomUUID())).toBeNull();
  });
});
