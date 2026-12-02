import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { PrivacyOperationError } from '../../operations/privacy/admin-authorization.js';
import type { AdminPermission } from '../security/admin-permissions.js';
import type { VerifiedAdmin } from '../security/admin-session-verifier.js';
import {
  AdminProtectedMediaService,
  type AdminProtectedMediaDependencies,
} from './admin-protected-media.service.js';
import type { AdminReadableMedia } from './repositories/player-media.repository.js';

const mocks = vi.hoisted(() => ({
  stillAuthorized: vi.fn(),
  authorizePrivacy: vi.fn(),
}));

vi.mock('../security/admin-revalidation.js', () => ({
  administratorStillAuthorized: mocks.stillAuthorized,
}));
vi.mock(
  '../../operations/privacy/admin-authorization.js',
  async (original) => ({
    ...(await original<
      typeof import('../../operations/privacy/admin-authorization.js')
    >()),
    authorizePrivacyAdministrator: mocks.authorizePrivacy,
  }),
);

const MEDIA_ID = '00000000-0000-4000-8000-000000009001';
const CASE_ID = '00000000-0000-4000-8000-000000009002';
const HOLDER = '00000000-0000-4000-8000-000000000011';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const BYTES = Buffer.from('contenido protegido');
const tx = {} as PoolClient;

function admin(permissions: AdminPermission[]): VerifiedAdmin {
  return {
    accountId: '00000000-0000-4000-8000-0000000000a1',
    sessionId: '00000000-0000-4000-8000-0000000000a2',
    actor: {
      tipo: 'ADMINISTRADOR',
      actorId: '00000000-0000-4000-8000-0000000000a1',
    },
    identityConfirmedAt: NOW,
    permissions,
  };
}

function file(change: Partial<AdminReadableMedia> = {}): AdminReadableMedia {
  return {
    objectKey: 'privacy/media/x',
    contentType: 'image/png',
    bytes: BYTES.length,
    sha256: createHash('sha256').update(BYTES).digest(),
    use: 'CARTA_BASE',
    caseId: null,
    holderId: null,
    ...change,
  };
}

function setup(found: AdminReadableMedia | null) {
  const d = {
    runner: {
      run: vi.fn((_c: unknown, work: (t: PoolClient) => Promise<unknown>) =>
        work(tx),
      ),
    },
    sessions: {},
    media: {
      findAdminReadable: vi.fn().mockResolvedValue(found),
      recordEvidenceAccess: vi.fn().mockResolvedValue(undefined),
    },
    objects: {
      prefix: 'privacy/',
      put: vi.fn(),
      read: vi.fn().mockResolvedValue(BYTES),
    },
    clock: () => NOW,
  };
  const service = new AdminProtectedMediaService(
    d as unknown as AdminProtectedMediaDependencies,
  );
  return { d, service };
}

const read = (
  service: AdminProtectedMediaService,
  who: VerifiedAdmin = admin(['ADMIN_MANAGE', 'ADMIN_PRIVACY']),
) => service.read(who, { mediaId: MEDIA_ID.toUpperCase(), requestId: 'req-1' });

describe('AdminProtectedMediaService', () => {
  beforeEach(() => {
    mocks.stillAuthorized.mockReset().mockResolvedValue(true);
    mocks.authorizePrivacy.mockReset().mockResolvedValue(NOW);
  });

  it('entrega el contenido administrativo con ADMIN_MANAGE sin registrar acceso personal', async () => {
    const { d, service } = setup(file());
    await expect(read(service)).resolves.toEqual({
      kind: 'media',
      contentType: 'image/png',
      data: BYTES,
    });
    expect(d.media.findAdminReadable).toHaveBeenCalledWith(tx, MEDIA_ID);
    expect(d.media.recordEvidenceAccess).not.toHaveBeenCalled();
    expect(mocks.authorizePrivacy).not.toHaveBeenCalled();
  });

  it.each(['CARTA_BASE', 'EVOLUCION', 'ILUSTRACION_UNIDAD'] as const)(
    'un administrador sin ADMIN_MANAGE no lee %s y recibe 404 sin tocar el almacenamiento',
    async (use) => {
      const { d, service } = setup(file({ use }));
      await expect(read(service, admin(['ADMIN_PRIVACY']))).resolves.toEqual({
        kind: 'rejected',
        code: 'RESOURCE_NOT_FOUND',
      });
      expect(d.objects.read).not.toHaveBeenCalled();
    },
  );

  it('una evidencia con titular exige ADMIN_PRIVACY, confirma identidad y registra el acceso antes de leer', async () => {
    const order: string[] = [];
    const { d, service } = setup(
      file({ use: 'EVIDENCIA_PRIVACIDAD', caseId: CASE_ID, holderId: HOLDER }),
    );
    mocks.authorizePrivacy.mockImplementation(() => {
      order.push('authorize');
      return Promise.resolve(NOW);
    });
    d.media.recordEvidenceAccess.mockImplementation(() => {
      order.push('audit');
      return Promise.resolve();
    });
    d.objects.read.mockImplementation(() => {
      order.push('storage');
      return Promise.resolve(BYTES);
    });

    await expect(read(service)).resolves.toMatchObject({ kind: 'media' });

    expect(d.media.recordEvidenceAccess).toHaveBeenCalledTimes(1);
    expect(d.media.recordEvidenceAccess).toHaveBeenCalledWith(
      tx,
      HOLDER,
      CASE_ID,
    );
    expect(order).toEqual(['authorize', 'audit', 'storage', 'authorize']);
  });

  it('una evidencia sin titular con cuenta se entrega a un administrador autorizado sin función de auditoría de titular', async () => {
    const { d, service } = setup(
      file({ use: 'EVIDENCIA_PRIVACIDAD', caseId: CASE_ID, holderId: null }),
    );
    await expect(read(service)).resolves.toMatchObject({ kind: 'media' });
    expect(d.media.recordEvidenceAccess).not.toHaveBeenCalled();
  });

  it('una evidencia sin ADMIN_PRIVACY es 404 y no registra nada', async () => {
    const { d, service } = setup(
      file({ use: 'EVIDENCIA_PRIVACIDAD', caseId: CASE_ID, holderId: HOLDER }),
    );
    await expect(read(service, admin(['ADMIN_MANAGE']))).resolves.toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(d.media.recordEvidenceAccess).not.toHaveBeenCalled();
    expect(d.objects.read).not.toHaveBeenCalled();
  });

  it('una evidencia sin identidad reciente pide reautenticar y no lee bytes', async () => {
    const { d, service } = setup(
      file({ use: 'EVIDENCIA_PRIVACIDAD', caseId: CASE_ID, holderId: HOLDER }),
    );
    mocks.authorizePrivacy.mockRejectedValue(
      new PrivacyOperationError('RECENT_AUTHENTICATION_REQUIRED'),
    );
    await expect(read(service)).resolves.toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    expect(d.media.recordEvidenceAccess).not.toHaveBeenCalled();
    expect(d.objects.read).not.toHaveBeenCalled();
  });

  it('un archivo inexistente o de otro uso es 404', async () => {
    const { d, service } = setup(null);
    await expect(read(service)).resolves.toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(d.objects.read).not.toHaveBeenCalled();
  });

  it('una sesión que ya no es válida es 401 y no consulta el archivo', async () => {
    mocks.stillAuthorized.mockResolvedValue(false);
    const { d, service } = setup(file());
    await expect(read(service)).resolves.toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.media.findAdminReadable).not.toHaveBeenCalled();
    expect(d.objects.read).not.toHaveBeenCalled();
  });

  it('una sesión revocada durante la espera del almacenamiento no recibe bytes', async () => {
    const { d, service } = setup(file());
    mocks.stillAuthorized
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expect(read(service)).resolves.toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.objects.read).toHaveBeenCalledTimes(1);
  });

  it('el permiso retirado durante la espera del almacenamiento tampoco entrega bytes', async () => {
    const { d, service } = setup(
      file({ use: 'EVIDENCIA_PRIVACIDAD', caseId: CASE_ID, holderId: HOLDER }),
    );
    mocks.authorizePrivacy
      .mockResolvedValueOnce(NOW)
      .mockRejectedValueOnce(
        new PrivacyOperationError('RECENT_AUTHENTICATION_REQUIRED'),
      );
    await expect(read(service)).resolves.toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    expect(d.media.recordEvidenceAccess).toHaveBeenCalledTimes(1);
  });

  it('sin almacenamiento configurado responde 503 antes de consultar nada', async () => {
    const { d, service } = setup(file());
    const without = new AdminProtectedMediaService({
      ...(d as unknown as AdminProtectedMediaDependencies),
      objects: null,
    });
    await expect(read(without)).resolves.toEqual({
      kind: 'rejected',
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(d.runner.run).not.toHaveBeenCalled();
    void service;
  });

  it('un fallo del almacenamiento es 503 y un binario alterado se trata como error de integridad', async () => {
    const down = setup(file());
    down.d.objects.read.mockRejectedValue(new Error('caído'));
    await expect(read(down.service)).resolves.toEqual({
      kind: 'rejected',
      code: 'SERVICE_UNAVAILABLE',
    });

    const altered = setup(file());
    altered.d.objects.read.mockResolvedValue(Buffer.from('otro contenido'));
    await expect(read(altered.service)).rejects.toThrow('MEDIA_INTEGRITY');
  });
});
