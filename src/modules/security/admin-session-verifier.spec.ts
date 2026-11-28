import { generateKeyPairSync } from 'node:crypto';
import type { PoolClient } from 'pg';
import { RegistrationJwtSigner } from '../../infrastructure/registration/registration-crypto.js';
import { AdminSessionVerifier } from './admin-session-verifier.js';
import { ADMIN_PERMISSIONS } from './admin-permissions.js';

const ACC = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const SES = '1c9f4d2b-6e30-4a7b-8d4f-8b2c3d4e5f60';
const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const signer = new RegistrationJwtSigner(
  pem,
  'iss',
  'player-aud',
  'k1',
  'admin-aud',
);
const NOW = new Date('2026-11-28T12:00:00Z');
const key = {
  publicKey: signer.publicKey,
  issuer: 'iss',
  audience: 'admin-aud',
  keyId: 'k1',
};
const tokenOf = (kind: 'admin' | 'player') =>
  (kind === 'admin' ? signer.signAdminAccess : signer.signPlayerAccess).call(
    signer,
    {
      accountId: ACC,
      sessionId: SES,
      issuedAt: NOW,
      expiresInSeconds: 900,
    },
  );

function verifier(found: unknown) {
  const findActive = vi.fn(async () => found);
  const runner = {
    read: async (w: (t: PoolClient) => Promise<unknown>) => w({} as PoolClient),
  } as never;
  return {
    v: new AdminSessionVerifier(
      key,
      runner,
      { findActive } as never,
      () => NOW,
    ),
    findActive,
  };
}
const active = (rol = 'ADMINISTRADOR') => ({
  id: SES,
  cuentaId: ACC,
  rol,
  identidadConfirmadaEn: null,
});

describe('AdminSessionVerifier', () => {
  it('acepta un token de administrador con sesion activa y concede los permisos', async () => {
    const { v, findActive } = verifier(active());
    const r = await v.verify(`Bearer ${tokenOf('admin')}`);
    expect(r).toMatchObject({
      ok: true,
      admin: {
        accountId: ACC,
        sessionId: SES,
        actor: { tipo: 'ADMINISTRADOR', actorId: ACC },
      },
    });
    expect(
      (r as { admin: { permissions: unknown } }).admin.permissions,
    ).toEqual(ADMIN_PERMISSIONS);
    expect(findActive).toHaveBeenCalledWith(
      expect.anything(),
      ACC,
      SES,
      'ADMINISTRADOR',
      NOW,
    );
  });
  it('rechaza un token de jugador sin consultar la base', async () => {
    const { v, findActive } = verifier(active());
    expect((await v.verify(`Bearer ${tokenOf('player')}`)).ok).toBe(false);
    expect(findActive).not.toHaveBeenCalled();
  });
  it.each([
    ['sin cabecera', undefined],
    ['esquema distinto', 'Basic abc'],
    ['basura', 'Bearer xx.yy.zz'],
  ])('%s', async (_n, header) => {
    const { v } = verifier(active());
    expect((await v.verify(header)).ok).toBe(false);
  });
  it('rechaza sesion inactiva o de otro rol', async () => {
    expect(
      (await verifier(null).v.verify(`Bearer ${tokenOf('admin')}`)).ok,
    ).toBe(false);
    expect(
      (await verifier(active('JUGADOR')).v.verify(`Bearer ${tokenOf('admin')}`))
        .ok,
    ).toBe(false);
  });
});
