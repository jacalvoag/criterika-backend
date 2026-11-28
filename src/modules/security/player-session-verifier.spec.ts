import { generateKeyPairSync } from 'node:crypto';
import type { PoolClient } from 'pg';
import { RegistrationJwtSigner } from '../../infrastructure/registration/registration-crypto.js';
import {
  bearerToken,
  playerTransactionContext,
  PlayerSessionVerifier,
} from './player-session-verifier.js';
import type { SessionIdentity } from './repositories/session-access.repository.js';

const accountId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const issuedAt = new Date('2026-11-28T12:00:00Z');
const now = new Date('2026-11-28T12:05:00Z');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signer = new RegistrationJwtSigner(
  rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  'criterika',
  'app',
  'k1',
);
const key = {
  publicKey: signer.publicKey,
  issuer: 'criterika',
  audience: 'app',
  keyId: 'k1',
};
const token = (session = sessionId) =>
  signer.signPlayerAccess({
    accountId,
    sessionId: session,
    issuedAt,
    expiresInSeconds: 900,
  });

interface StoredSession {
  id: string;
  cuentaId: string;
  rol: SessionIdentity['rol'];
  creadaEn: Date;
  expiraEn: Date;
  revocadaEn: Date | null;
}
/** Same predicate as PostgresSessionAccessRepository.findActive. */
function sessions(rows: StoredSession[]) {
  const tx = {} as PoolClient;
  const findActive = vi.fn(
    async (
      client: PoolClient,
      account: string,
      session: string,
      role: SessionIdentity['rol'],
      at: Date,
    ): Promise<SessionIdentity | null> => {
      expect(client).toBe(tx);
      const row = rows.find(
        (r) =>
          r.id === session &&
          r.cuentaId === account &&
          r.rol === role &&
          r.revocadaEn === null &&
          r.creadaEn <= at &&
          r.expiraEn > at,
      );
      return row
        ? {
            id: row.id,
            cuentaId: row.cuentaId,
            rol: row.rol,
            creadaEn: row.creadaEn,
            expiraEn: row.expiraEn,
            identidadConfirmadaEn: null,
          }
        : null;
    },
  );
  const runner = {
    read: vi.fn((work: (c: PoolClient) => unknown) => work(tx)),
  };
  return { findActive, runner } as const;
}
const active: StoredSession = {
  id: sessionId,
  cuentaId: accountId,
  rol: 'JUGADOR',
  creadaEn: issuedAt,
  expiraEn: new Date('2026-12-28T12:00:00Z'),
  revocadaEn: null,
};
function verifier(rows: StoredSession[]) {
  const s = sessions(rows);
  return {
    ...s,
    service: new PlayerSessionVerifier(
      key,
      s.runner as never,
      { findActive: s.findActive },
      () => now,
    ),
  };
}

describe('PlayerSessionVerifier', () => {
  it('entrega cuenta, sesión y actor cuando token y sesión son válidos', async () => {
    const { service, findActive } = verifier([active]);
    const result = await service.verify(`Bearer ${token()}`);
    expect(result).toEqual({
      ok: true,
      player: {
        accountId,
        sessionId,
        actor: { tipo: 'JUGADOR', actorId: accountId },
        identityConfirmedAt: null,
      },
    });
    expect(findActive).toHaveBeenCalledWith(
      expect.anything(),
      accountId,
      sessionId,
      'JUGADOR',
      now,
    );
  });

  it('rechaza una sesión revocada', async () => {
    const { service } = verifier([{ ...active, revocadaEn: issuedAt }]);
    expect(await service.verify(`Bearer ${token()}`)).toEqual({
      ok: false,
      reason: 'SESSION_INACTIVE',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it('rechaza una sesión vencida con el reloj del servidor', async () => {
    const { service } = verifier([{ ...active, expiraEn: now }]);
    expect(await service.verify(`Bearer ${token()}`)).toMatchObject({
      ok: false,
      reason: 'SESSION_INACTIVE',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it('rechaza una sesión inexistente o de otro titular', async () => {
    const missing = verifier([]);
    expect(await missing.service.verify(`Bearer ${token()}`)).toMatchObject({
      ok: false,
      reason: 'SESSION_INACTIVE',
    });
    const foreign = verifier([
      { ...active, cuentaId: '33333333-3333-4333-8333-333333333333' },
    ]);
    expect(await foreign.service.verify(`Bearer ${token()}`)).toMatchObject({
      ok: false,
      reason: 'SESSION_INACTIVE',
    });
  });

  it('no consulta la sesión si el token no es válido', async () => {
    const { service, runner } = verifier([active]);
    expect(await service.verify(`Bearer ${token()}x`)).toEqual({
      ok: false,
      reason: 'INVALID_SIGNATURE',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(runner.read).not.toHaveBeenCalled();
  });

  it('exige el esquema Bearer exacto', async () => {
    const { service } = verifier([active]);
    for (const header of [
      undefined,
      '',
      token(),
      `bearer ${token()}`,
      `Bearer  ${token()}`,
    ])
      expect(await service.verify(header)).toMatchObject({
        ok: false,
        reason: 'MISSING_CREDENTIALS',
        code: 'AUTHENTICATION_REQUIRED',
      });
    expect(bearerToken(['Bearer a'])).toBeNull();
  });

  it('construye el contexto de actor para TransactionRunner.run', () => {
    expect(
      playerTransactionContext(
        {
          accountId,
          sessionId,
          actor: { tipo: 'JUGADOR', actorId: accountId },
          identityConfirmedAt: null,
        },
        'req-1',
      ),
    ).toEqual({ requestId: 'req-1', tipo: 'JUGADOR', actorId: accountId });
  });
});
