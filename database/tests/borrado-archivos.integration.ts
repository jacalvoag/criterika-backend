import { randomUUID } from 'node:crypto';
import { legalPublicationFixture } from './helpers/legal-publication.fixture.js';
import { TransactionRunner } from '../../src/database/transaction-runner.js';
import { PersistenceInvariantError } from '../../src/database/persistence-values.js';
import type { ObjectStorage } from '../../src/modules/system/object-storage.port.js';
import { FileDeletionService } from '../../src/modules/system/file-deletion.service.js';
import { PostgresFileDeletionRepository } from '../../src/modules/system/repositories/file-deletion.repository.js';

const { operator, player, at } = legalPublicationFixture();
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
    await file({ state: 'PENDIENTE_BORRADO', use: 'CARTA_BASE', owner: null });
    const listed = await tx<{ id: string }[]>((c) =>
      repository.listDue(c, at, 10),
    );
    expect(listed.map((f) => f.id).sort()).toEqual([due.id, noDate.id].sort());
    expect(
      await tx<{ id: string }[]>((c) =>
        repository.listDue(c, at, 10, [due.id]),
      ),
    ).toHaveLength(1);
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
    expect(await tx<boolean>((c) => repository.markDeleted(c, active.id))).toBe(
      false,
    );
    expect(
      await tx<boolean>((c) => repository.markDeleted(c, pending.id)),
    ).toBe(true);
    expect(await state(active.id)).toBe('ACTIVO');
    expect(await state(pending.id)).toBe('BORRADO');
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
