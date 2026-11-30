import { createHash, randomUUID } from 'node:crypto';
import { playerPersistenceFixture } from './helpers/player-persistence.fixture.js';
import { PostgresFileDeletionRepository } from '../../src/modules/system/repositories/file-deletion.repository.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PostgresPlayerMediaRepository } from '../../src/modules/media/repositories/player-media.repository.js';

const h = playerPersistenceFixture();
const media = new PostgresPlayerMediaRepository();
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

async function stagedAvatar(owner = h.player, at = new Date()) {
  return h.own(
    (tx) =>
      media.stageAvatar(
        tx,
        owner,
        upload(),
        new Date(at.getTime() + 60 * minute),
      ),
    owner,
  );
}

describe('avatar del jugador en archivos y cuentas', () => {
  it('prepara el archivo como pendiente con vencimiento y sin tocar la cuenta', async () => {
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
      estado: 'PENDIENTE_BORRADO',
      propietario_cuenta_id: h.player,
    });
    expect(await account()).toEqual(before);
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

  it('no activa un archivo ajeno, vencido o ya activo', async () => {
    const foreign = await stagedAvatar(h.other);
    const now = new Date();
    expect(
      await h.own((tx) => media.activateAvatar(tx, h.player, foreign.id, now)),
    ).toBe('GONE');
    const staged = await stagedAvatar();
    expect(
      await h.own((tx) =>
        media.activateAvatar(
          tx,
          h.player,
          staged.id,
          new Date(now.getTime() + 61 * minute),
        ),
      ),
    ).toBe('GONE');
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

  it('el worker de purga borra avatares retirados o abandonados, nunca el vigente', async () => {
    const abandoned = await stagedAvatar(
      h.player,
      new Date(Date.now() - 2 * 60 * minute),
    );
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
