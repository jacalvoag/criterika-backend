import { randomUUID } from 'node:crypto';
import { PostgresAdminIdentityRepository } from '../../src/modules/accounts/repositories/admin-identity.repository.js';
import { CredentialAttemptLimiter } from '../../src/modules/auth/credential-attempt-limiter.js';
import { PlayerLogoutService } from '../../src/modules/auth/player-logout.js';
import { SessionReauthentication } from '../../src/modules/auth/session-reauthentication.js';
import { hasRecentIdentity } from '../../src/modules/auth/session-reauthentication.js';
import { PostgresSessionIdentityRepository } from '../../src/modules/security/repositories/session-identity.repository.js';
import { AdminRefreshApplication } from '../../src/modules/auth/admin-session-refresh-application.js';
import { AdminSessionRefresh } from '../../src/modules/auth/admin-session-refresh.js';
import { AdminSessionVerifier } from '../../src/modules/security/admin-session-verifier.js';
import { AdminSessionsService } from '../../src/modules/security/admin-sessions.service.js';
import { authHarness, PASSWORD } from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const adminSessions = new AdminSessionsService(h.sessionRepo, h.signer);
const sessions = new AdminSessionRefresh({
  sessions: h.access,
  identities: new PostgresAdminIdentityRepository(),
  access: adminSessions,
  runner: h.runner,
});
const app = new AdminRefreshApplication({
  refresh: sessions,
  idempotency: h.idempotency,
  unitOfWork: h.unitOfWork,
});
const verifier = new AdminSessionVerifier(
  {
    publicKey: h.signer.publicKey,
    issuer: 'criterika-api',
    audience: 'criterika-admin',
    keyId: 'player-v1',
  },
  h.runner,
  h.access,
);
type Session = {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  sessionExpiresAt: string;
};

const issue = () =>
  h.runner.run({ tipo: 'SISTEMA', requestId: randomUUID() }, (tx) =>
    adminSessions.issueForAdmin(tx, ADMIN_ID, new Date()),
  );
const refresh = (token: string, key = randomUUID()) => app.refresh(token, key);
const row = async (id: string) =>
  (
    await h.operator.query(
      'SELECT creada_en,expira_en,revocada_en FROM criterika.sesiones WHERE id=$1',
      [id],
    )
  ).rows[0] as { creada_en: Date; expira_en: Date; revocada_en: Date | null };

beforeAll(() => h.prepare());
beforeEach(async () => {
  await h.reset();
  await h.asOperator([
    [
      `UPDATE criterika.cuentas SET contrasena_hash=$2,correo_confirmado_en=now(),nombre='Admin Uno' WHERE id=$1`,
      [ADMIN_ID, await h.passwords.hash(PASSWORD)],
    ],
  ]);
});
afterAll(() => h.close());

describe('refresh de administrador', () => {
  it('rota el refresh sin extender las ocho horas', async () => {
    const first = await issue();
    const r = await refresh(first.refreshToken);
    expect(r.status).toBe(200);
    const next = r.body as unknown as Session;
    expect(next.refreshToken).not.toBe(first.refreshToken);
    expect(next.sessionId).toBe(first.sessionId);
    expect(next.sessionExpiresAt).toBe(first.sessionExpiresAt.toISOString());
    const s = await row(first.sessionId);
    expect(s.expira_en.getTime() - s.creada_en.getTime()).toBe(8 * 3600_000);
    expect(await verifier.verify(`Bearer ${next.accessToken}`)).toMatchObject({
      ok: true,
      admin: { accountId: ADMIN_ID, sessionId: first.sessionId },
    });
    expect((await refresh(next.refreshToken)).status).toBe(200);
  });

  it('el refresh anterior es reutilizacion: revoca la sesion entera', async () => {
    const first = await issue();
    const next = (await refresh(first.refreshToken)).body as unknown as Session;
    expect(await refresh(first.refreshToken)).toMatchObject({
      status: 401,
      body: { code: 'REFRESH_REUSED' },
    });
    expect((await row(first.sessionId)).revocada_en).not.toBeNull();
    expect(await refresh(next.refreshToken)).toMatchObject({ status: 401 });
    expect((await verifier.verify(`Bearer ${next.accessToken}`)).ok).toBe(
      false,
    );
  });

  it('no acepta el refresh de un jugador', async () => {
    const player = await h.login();
    expect(await refresh(player.refreshToken)).toMatchObject({
      status: 401,
      body: { code: 'AUTHENTICATION_REQUIRED' },
    });
    expect((await h.session(player.sessionId)).revocada_en).toBeNull();
  });

  it.each([
    ['token desconocido', async () => 'U'.repeat(43)],
    [
      'sesion vencida',
      async () => {
        const s = await issue();
        await h.asOperator([
          [
            "UPDATE criterika.sesiones SET creada_en=now()-interval '9 hours',expira_en=now()-interval '1 hour' WHERE id=$1",
            [s.sessionId],
          ],
        ]);
        return s.refreshToken;
      },
    ],
    [
      'sesion revocada',
      async () => {
        const s = await issue();
        await h.asOperator([
          [
            'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
            [s.sessionId],
          ],
        ]);
        return s.refreshToken;
      },
    ],
    [
      'cuenta deshabilitada',
      async () => {
        const s = await issue();
        await h.asOperator([
          [
            "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
            [ADMIN_ID],
          ],
        ]);
        return s.refreshToken;
      },
    ],
  ])('%s: 401 sin rotar', async (_n, prepare) => {
    expect(await refresh(await prepare())).toMatchObject({ status: 401 });
  });

  it('dos refrescos simultaneos con el mismo secreto: solo uno renueva', async () => {
    const first = await issue();
    const [a, b] = await Promise.all([
      refresh(first.refreshToken),
      refresh(first.refreshToken),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 401]);
  });

  it('repetir la clave devuelve el mismo resultado y sin sesion activa se niega', async () => {
    const first = await issue();
    const key = randomUUID();
    const one = await refresh(first.refreshToken, key);
    const again = await refresh(first.refreshToken, key);
    expect(again).toMatchObject({ status: 200, replayed: true });
    expect((again.body as unknown as Session).refreshToken).toBe(
      (one.body as unknown as Session).refreshToken,
    );
    await sessions.logout(
      (one.body as unknown as Session).refreshToken,
      randomUUID(),
    );
    expect(await refresh(first.refreshToken, key)).toMatchObject({
      status: 403,
    });
  });

  it('la misma clave con otro secreto es conflicto', async () => {
    const first = await issue();
    const key = randomUUID();
    await refresh(first.refreshToken, key);
    expect(await refresh('V'.repeat(43), key)).toMatchObject({ status: 409 });
  });
});

describe('cierre de sesion de administrador', () => {
  it('revoca la sesion y el access deja de servir', async () => {
    const s = await issue();
    expect(await sessions.logout(s.refreshToken, randomUUID())).toBe('closed');
    expect((await row(s.sessionId)).revocada_en).not.toBeNull();
    expect((await verifier.verify(`Bearer ${s.accessToken}`)).ok).toBe(false);
    expect(await sessions.logout(s.refreshToken, randomUUID())).toBe(
      'rejected',
    );
  });
  it('funciona con el access vencido: solo necesita el refresh', async () => {
    const s = await issue();
    await h.asOperator([
      [
        "UPDATE criterika.sesiones SET creada_en=now()-interval '2 hours' WHERE id=$1",
        [s.sessionId],
      ],
    ]);
    expect(await sessions.logout(s.refreshToken, randomUUID())).toBe('closed');
  });
  it('cierra tambien con el refresh anterior de la misma sesion', async () => {
    const s = await issue();
    await refresh(s.refreshToken);
    expect(await sessions.logout(s.refreshToken, randomUUID())).toBe('closed');
  });
  it('no cierra sesiones de jugador ni de otro administrador', async () => {
    const player = await h.login();
    expect(await sessions.logout(player.refreshToken, randomUUID())).toBe(
      'rejected',
    );
    expect((await h.session(player.sessionId)).revocada_en).toBeNull();
    const a = await issue();
    const b = await issue();
    await sessions.logout(a.refreshToken, randomUUID());
    expect((await row(b.sessionId)).revocada_en).toBeNull();
  });
  it('el token de jugador no abre rutas de administrador', async () => {
    const player = await h.login();
    expect((await verifier.verify(`Bearer ${player.accessToken}`)).ok).toBe(
      false,
    );
  });
});

describe('reautenticacion y cierre generalizado con sesion de administrador', () => {
  it('no confirma una sesión vencida al obtener el bloqueo de cuenta', async () => {
    const s = await issue();
    const session = await row(s.sessionId);
    const at = new Date(new Date(session.expira_en).getTime() - 1000);
    const expires = new Date(session.expira_en);
    const identities = new PostgresSessionIdentityRepository();
    const confirmed = await h.runner.run(
      { tipo: 'ADMINISTRADOR', actorId: ADMIN_ID, requestId: randomUUID() },
      async (tx) => {
        const hash = await identities.readCredential(tx, ADMIN_ID);
        return identities.confirm(
          tx,
          ADMIN_ID,
          s.sessionId,
          hash!,
          at,
          () => expires,
        );
      },
    );
    expect(confirmed).toBe(false);
    expect((await h.session(s.sessionId)).identidad_confirmada_en).toBeNull();
  });
  const reauth = () =>
    new SessionReauthentication({
      runner: h.runner,
      identities: new PostgresSessionIdentityRepository(),
      passwords: h.passwords,
      limiter: new CredentialAttemptLimiter(),
    });
  const principal = async (accessToken: string) => {
    const r = await verifier.verify(`Bearer ${accessToken}`);
    if (!r.ok) throw new Error('sin sesion');
    return r.admin;
  };

  it('confirma la identidad de la sesion de administrador durante cinco minutos', async () => {
    const s = await issue();
    expect((await principal(s.accessToken)).identityConfirmedAt).toBeNull();
    const r = await reauth().confirm(
      await principal(s.accessToken),
      PASSWORD,
      randomUUID(),
    );
    expect(r.kind).toBe('confirmed');
    const after = await principal(s.accessToken);
    expect(hasRecentIdentity(after.identityConfirmedAt, new Date())).toBe(true);
    expect(
      hasRecentIdentity(
        after.identityConfirmedAt,
        new Date(Date.now() + 6 * 60_000),
      ),
    ).toBe(false);
  });
  it('contrasena incorrecta no confirma', async () => {
    const s = await issue();
    const r = await reauth().confirm(
      await principal(s.accessToken),
      'Otra-contrasena-2026',
      randomUUID(),
    );
    expect(r).toEqual({ kind: 'rejected', code: 'INVALID_CREDENTIALS' });
    expect((await principal(s.accessToken)).identityConfirmedAt).toBeNull();
  });
  it('POST /auth/logout con sesion de administrador revoca solo esa sesion', async () => {
    const a = await issue();
    const b = await issue();
    await new PlayerLogoutService({
      runner: h.runner,
      sessions: h.access,
    }).logout(await principal(a.accessToken), randomUUID());
    expect((await row(a.sessionId)).revocada_en).not.toBeNull();
    expect((await row(b.sessionId)).revocada_en).toBeNull();
  });
});
