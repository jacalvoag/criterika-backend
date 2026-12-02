import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import type { ObjectStorage } from '../../src/modules/system/object-storage.port.js';
import { FileDeletionService } from '../../src/modules/system/file-deletion.service.js';
import { PostgresFileDeletionRepository } from '../../src/modules/system/repositories/file-deletion.repository.js';

const { operator, at } = legalPublicationFixture();
const repository = new PostgresFileDeletionRepository();
// Maintenance context needs a maintenance-capable login; the operator pool is the disposable equivalent.
const maintenance = new TransactionRunner(operator);
const hour = 3_600_000;
const at0 = (offsetMs: number) => new Date(at.getTime() + offsetMs);

class FakeStorage implements ObjectStorage {
  readonly objects = new Set<string>();
  readonly failing = new Set<string>();
  readonly calls: string[] = [];
  delete(key: string): Promise<'DELETED' | 'ABSENT'> {
    this.calls.push(key);
    if (this.failing.has(key)) return Promise.reject(new Error('caído'));
    return Promise.resolve(this.objects.delete(key) ? 'DELETED' : 'ABSENT');
  }
}

async function file(
  options: {
    use?: string;
    state?: string;
    notBefore?: Date | null;
    owner?: string | null;
  } = {},
) {
  const id = randomUUID();
  const key = `opaca/${id}`;
  await operator.query(
    `INSERT INTO criterika.archivos
    (id,clave_objeto,uso,propietario_cuenta_id,tipo_contenido,bytes,sha256,estado,eliminar_despues_de)
    VALUES ($1,$2,$3,$4,$8,1000,$5,$6,$7)`,
    [
      id,
      key,
      options.use ?? 'EVIDENCIA_PRIVACIDAD',
      options.owner === undefined ? null : options.owner,
      Buffer.alloc(32, 5),
      options.state ?? 'ACTIVO',
      options.notBefore ?? null,
      (options.use ?? 'EVIDENCIA_PRIVACIDAD') === 'EVIDENCIA_PRIVACIDAD'
        ? 'application/pdf'
        : 'image/png',
    ],
  );
  return { id, key };
}

const tx = <T>(work: Parameters<TransactionRunner['run']>[1]) =>
  maintenance.run(
    { tipo: 'MANTENIMIENTO', requestId: randomUUID(), motivo: 'Prueba' },
    work,
  ) as Promise<T>;
async function resolution(
  fileId: string | null,
  holdUntil: Date | null,
): Promise<string> {
  const requestId = randomUUID();
  await tx(async (c) => {
    await c.query(
      `INSERT INTO criterika.solicitudes_privacidad
      (id,folio,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,limite_respuesta_en)
      VALUES ($1::uuid,($1::uuid)::text,'Solicitante ficticio','ficticio@example.invalid',
        'OPOSICION','DATOS_ESPECIFICOS','Expediente privado ficticio',$2)`,
      [requestId, at0(24 * hour)],
    );
    const prior = fileId
      ? (
          await c.query(
            "UPDATE criterika.archivos SET estado='ACTIVO' WHERE id=$1 RETURNING id",
            [fileId],
          )
        ).rows[0]
      : null;
    if (fileId)
      await c.query(
        'INSERT INTO criterika.adjuntos_privacidad(solicitud_id,archivo_id) VALUES ($1,$2)',
        [requestId, fileId],
      );
    if (prior)
      await c.query(
        "UPDATE criterika.archivos SET estado='PENDIENTE_BORRADO' WHERE id=$1",
        [fileId],
      );
    await c.query(
      `INSERT INTO criterika.resoluciones_privacidad
      (solicitud_id,resultado,motivo_privado,fundamento,bloqueo_hasta)
      VALUES ($1,'PARCIAL','Resolución privada ficticia','Fundamento ficticio',$2)`,
      [requestId, holdUntil],
    );
  });
  return requestId;
}

const state = async (id: string) =>
  (
    await operator.query<{ estado: string }>(
      'SELECT estado FROM criterika.archivos WHERE id=$1',
      [id],
    )
  ).rows[0]?.estado;

describe('contrato de borrado de archivos', () => {
  it('solicita el borrado de evidencia activa o registrada y es repetible', async () => {
    const active = await file({ state: 'ACTIVO' });
    const registered = await file({ state: 'REGISTRADO' });
    expect(
      await tx<boolean>((c) => repository.requestDeletion(c, active.id, at)),
    ).toBe(true);
    expect(
      await tx<boolean>((c) =>
        repository.requestDeletion(c, registered.id, at),
      ),
    ).toBe(true);
    expect(
      await tx<boolean>((c) =>
        repository.requestDeletion(c, active.id, at0(hour)),
      ),
    ).toBe(false);
    expect(await state(active.id)).toBe('PENDIENTE_BORRADO');
  });

  it('no programa usos distintos de evidencia de privacidad ni archivos ya borrados', async () => {
    const avatar = await file({ use: 'CARTA_BASE', owner: null });
    const gone = await file({ state: 'BORRADO' });
    expect(
      await tx<boolean>((c) => repository.requestDeletion(c, avatar.id, at)),
    ).toBe(false);
    expect(
      await tx<boolean>((c) => repository.requestDeletion(c, gone.id, at)),
    ).toBe(false);
    expect(await state(avatar.id)).toBe('ACTIVO');
  });

  it('lista solo programados vencidos y respeta exclusiones y tope', async () => {
    const due = await file({
      state: 'PENDIENTE_BORRADO',
      notBefore: at0(-hour),
    });
    const noDate = await file({ state: 'PENDIENTE_BORRADO' });
    await file({ state: 'PENDIENTE_BORRADO', notBefore: at0(hour) });
    await file({ state: 'ACTIVO' });
    // No account references it: a replaced or abandoned avatar is due too.
    const avatar = await file({ state: 'PENDIENTE_BORRADO', use: 'AVATAR' });
    const media = await file({
      state: 'PENDIENTE_BORRADO',
      use: 'CARTA_BASE',
      owner: null,
      notBefore: at0(-hour),
    });
    const listed = await tx<{ id: string }[]>((c) =>
      repository.listDue(c, at, 10),
    );
    expect(listed.map((f) => f.id).sort()).toEqual(
      [due.id, noDate.id, avatar.id, media.id].sort(),
    );
    expect(
      await tx<{ id: string }[]>((c) =>
        repository.listDue(c, at, 10, [due.id]),
      ),
    ).toHaveLength(3);
    expect(
      await tx<unknown[]>((c) => repository.listDue(c, at, 1)),
    ).toHaveLength(1);
    await expect(
      tx((c) => repository.listDue(c, at, 0)),
    ).rejects.toBeInstanceOf(PersistenceInvariantError);
  });

  it('marca BORRADO solo desde PENDIENTE_BORRADO', async () => {
    const active = await file({ state: 'ACTIVO' });
    const pending = await file({ state: 'PENDIENTE_BORRADO' });
    expect(
      await tx<boolean>((c) =>
        repository.markDeleted(c, active.id, randomUUID()),
      ),
    ).toBe(false);
    const reservation = await tx<{ reservation: string }>((c) =>
      repository.reserve(c, pending.id, at),
    );
    expect(
      await tx<boolean>((c) =>
        repository.markDeleted(c, pending.id, reservation.reservation),
      ),
    ).toBe(true);
    expect(await state(active.id)).toBe('ACTIVO');
    expect(await state(pending.id)).toBe('BORRADO');
  });

  describe('bloqueo fundado', () => {
    const listed = async (now = at) =>
      (await tx<{ id: string }[]>((c) => repository.listDue(c, now, 10))).map(
        (f) => f.id,
      );

    it('un bloqueo vigente retiene el archivo aunque ya esté programado', async () => {
      const held = await file({ state: 'PENDIENTE_BORRADO' });
      const free = await file({ state: 'PENDIENTE_BORRADO' });
      await resolution(held.id, at0(hour));
      expect(await listed()).toEqual([free.id]);
      expect(await tx<number>((c) => repository.countHeld(c, at))).toBe(1);
    });

    it('un bloqueo vencido o sin vencimiento no retiene', async () => {
      const expired = await file({ state: 'PENDIENTE_BORRADO' });
      const none = await file({ state: 'PENDIENTE_BORRADO' });
      await resolution(expired.id, at0(-hour));
      await resolution(none.id, null);
      expect((await listed()).sort()).toEqual([expired.id, none.id].sort());
      expect(await tx<number>((c) => repository.countHeld(c, at))).toBe(0);
    });

    it('el bloqueo se evalúa al momento de borrar y se libera al vencer', async () => {
      const target = await file({ state: 'PENDIENTE_BORRADO' });
      await resolution(target.id, at0(hour));
      expect(await listed(at)).toEqual([]);
      expect(await listed(at0(2 * hour))).toEqual([target.id]);
    });

    it('el bloqueo de otro expediente no retiene un archivo con su propio expediente', async () => {
      const target = await file({ state: 'PENDIENTE_BORRADO' });
      const other = await file({ state: 'PENDIENTE_BORRADO' });
      await resolution(target.id, null);
      await resolution(other.id, at0(hour));
      expect(await listed()).toEqual([target.id]);
      expect(await tx<number>((c) => repository.countHeld(c, at))).toBe(1);
    });

    it('el servicio no llama al almacenamiento para un archivo retenido y lo informa', async () => {
      const storage = new FakeStorage();
      const service = new FileDeletionService(maintenance, repository, storage);
      const held = await file({ state: 'PENDIENTE_BORRADO' });
      storage.objects.add(held.key);
      await resolution(held.id, at0(hour));
      expect(await service.cycle(10, () => at)).toMatchObject({
        deleted: 0,
        held: 1,
        partial: false,
        failures: [],
      });
      expect(storage.calls).toEqual([]);
      expect(await state(held.id)).toBe('PENDIENTE_BORRADO');
    });
  });

  describe('servicio con almacenamiento simulado', () => {
    const build = () => {
      const storage = new FakeStorage();
      return {
        storage,
        service: new FileDeletionService(maintenance, repository, storage),
      };
    };

    it('borra el binario y marca BORRADO; un segundo ciclo no encuentra trabajo', async () => {
      const { service, storage } = build();
      const target = await file({ state: 'PENDIENTE_BORRADO' });
      storage.objects.add(target.key);
      expect(await service.cycle(10, () => at)).toMatchObject({ deleted: 1 });
      expect(storage.objects.has(target.key)).toBe(false);
      expect(await state(target.id)).toBe('BORRADO');
      expect(await service.cycle(10, () => at)).toMatchObject({
        deleted: 0,
        alreadyAbsent: 0,
        partial: false,
      });
    });

    it('si el almacenamiento falla el archivo sigue pendiente y se recupera después', async () => {
      const { service, storage } = build();
      const ok = await file({ state: 'PENDIENTE_BORRADO' });
      const bad = await file({ state: 'PENDIENTE_BORRADO' });
      storage.objects.add(ok.key).add(bad.key);
      storage.failing.add(bad.key);
      expect(await service.cycle(10, () => at)).toMatchObject({
        deleted: 1,
        failed: 1,
        failures: ['FILE_STORAGE_DELETE_FAILED'],
      });
      expect(await state(ok.id)).toBe('BORRADO');
      expect(await state(bad.id)).toBe('PENDIENTE_BORRADO');
      storage.failing.clear();
      expect(await service.cycle(10, () => at)).toMatchObject({ deleted: 1 });
      expect(await state(bad.id)).toBe('BORRADO');
    });

    it('un binario ya ausente tras una caída converge a BORRADO', async () => {
      const { service } = build();
      const orphan = await file({ state: 'PENDIENTE_BORRADO' });
      expect(await service.cycle(10, () => at)).toMatchObject({
        alreadyAbsent: 1,
        partial: false,
      });
      expect(await state(orphan.id)).toBe('BORRADO');
    });

    it('no toca archivos cuya espera no terminó', async () => {
      const { service, storage } = build();
      const later = await file({
        state: 'PENDIENTE_BORRADO',
        notBefore: at0(hour),
      });
      storage.objects.add(later.key);
      await service.cycle(10, () => at);
      expect(storage.calls).toEqual([]);
      expect(await state(later.id)).toBe('PENDIENTE_BORRADO');
    });
  });
});
