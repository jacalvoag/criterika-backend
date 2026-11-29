import { randomUUID } from 'node:crypto';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import { CredentialAttemptLimiter } from '../../src/modules/auth/credential-attempt-limiter.js';
import {
  encodeSessionCursor,
  PlayerSessionManagement,
} from '../../src/modules/auth/player-session-management.js';
import { SessionReauthentication } from '../../src/modules/auth/session-reauthentication.js';
import { PostgresSessionIdentityRepository } from '../../src/modules/security/repositories/session-identity.repository.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import { authHarness, PASSWORD, PLAYER_ID } from './helpers/auth-harness.js';

const h = authHarness();
const store = new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8));
let clockNow: (() => Date) | undefined;
const service = new PlayerSessionManagement({
  runner: h.runner,
  management: new PostgresSessionManagementRepository(),
  sessions: h.access,
  idempotency: store,
  clock: () => (clockNow ? clockNow() : new Date()),
});

const OTHER_EMAIL = 'otra@example.invalid';
const confirmAt = (sessionId: string, at: Date) =>
  h.asOperator([
    [
      'UPDATE criterika.sesiones SET identidad_confirmada_en=$2 WHERE id=$1',
      [sessionId, at],
    ],
  ]);
const row = async (id: string) =>
  (
    await h.operator.query(
      'SELECT id,revocada_en,identidad_confirmada_en FROM criterika.sesiones WHERE id=$1',
      [id],
    )
  ).rows[0] as
    | {
        id: string;
        revocada_en: Date | null;
        identidad_confirmada_en: Date | null;
      }
    | undefined;
const claims = async () =>
  (
    await h.operator.query(
      "SELECT count(*)::int AS n FROM criterika.controles_idempotencia WHERE metodo='DELETE'",
    )
  ).rows[0].n as number;
const revoke = async (
  actor: { accessToken: string },
  target: string,
  key = randomUUID(),
) =>
  service.revoke(
    await h.authenticate(actor.accessToken),
    target,
    key,
    randomUUID(),
  );
const list = async (
  actor: { accessToken: string },
  cursor?: unknown,
  limit?: unknown,
) => service.list(await h.authenticate(actor.accessToken), { cursor, limit });
/** A fresh confirmation, as POST /auth/reauthentications leaves it. */
const confirmed = async () => {
  const s = await h.login();
  await confirmAt(s.sessionId, new Date());
  return s;
};

beforeAll(() => h.prepare());
beforeEach(async () => {
  clockNow = undefined;
  await h.reset();
});
afterAll(() => h.close());

describe('GET /me/sessions', () => {
  it('muestra solo sesiones activas propias, con la actual marcada y sin datos internos', async () => {
    const a = await h.login();
    const b = await h.login();
    const gone = await h.login();
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [gone.sessionId],
      ],
    ]);
    const expired = await h.login();
    await h.asOperator([
      [
        "UPDATE criterika.sesiones SET creada_en=now()-interval '40 days',expira_en=now()-interval '10 days' WHERE id=$1",
        [expired.sessionId],
      ],
    ]);
    await h.login(OTHER_EMAIL);
    const r = await list(b);
    expect(r.kind).toBe('page');
    const page = (
      r as unknown as {
        page: { items: Record<string, unknown>[]; nextCursor: string | null };
      }
    ).page;
    expect(page.items.map((i) => i.id)).toEqual([b.sessionId, a.sessionId]);
    expect(page.items.map((i) => i.esActual)).toEqual([true, false]);
    expect(Object.keys(page.items[0]).sort()).toEqual([
      'creadaEn',
      'esActual',
      'expiraEn',
      'id',
      'rol',
    ]);
    expect(JSON.stringify(page)).not.toMatch(/refresh|hash|token|ip/i);
    expect(page.nextCursor).toBeNull();
  });

  it('pagina de forma estable sin repetir ni omitir, aunque una sesión ya vista se revoque', async () => {
    const all = [] as string[];
    for (let i = 0; i < 5; i++) all.push((await h.login()).sessionId);
    const caller = await h.login();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 4; i++) {
      const r = await list(caller, cursor, '2');
      const page = (
        r as { page: { items: { id: string }[]; nextCursor: string | null } }
      ).page;
      seen.push(...page.items.map((x) => x.id));
      if (i === 0)
        await h.asOperator([
          [
            'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
            [page.items[1].id],
          ],
        ]);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(6);
    expect(seen[0]).toBe(caller.sessionId);
    expect(seen.slice(1)).toEqual([...all].reverse());
  });

  it('un cursor de otra cuenta, inexistente o manipulado no da acceso cruzado', async () => {
    const mine = await h.login();
    const theirs = await h.login(OTHER_EMAIL);
    for (const cursor of [
      encodeSessionCursor(theirs.sessionId),
      encodeSessionCursor(randomUUID()),
      'x'.repeat(40),
    ])
      expect(await list(mine, cursor)).toEqual({
        kind: 'rejected',
        code: 'INVALID_CURSOR',
      });
  });

  it('un límite fuera de rango se rechaza', async () => {
    const a = await h.login();
    expect(await list(a, undefined, '0')).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
    });
    expect(await list(a, undefined, '101')).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
    });
  });

  it('una sesión revocada, vencida o de cuenta deshabilitada deja de autenticar y de listar', async () => {
    const a = await h.login();
    const player = await h.authenticate(a.accessToken);
    await h.asOperator([
      [
        "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
        [PLAYER_ID],
      ],
    ]);
    expect(
      await service.list(player, { cursor: undefined, limit: undefined }),
    ).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
    expect((await h.verifier.verify(`Bearer ${a.accessToken}`)).ok).toBe(false);
  });
});

describe('DELETE /me/sessions/{id}', () => {
  it('sin confirmación o con confirmación vencida: 403 y la sesión sigue activa', async () => {
    const a = await h.login();
    const b = await h.login();
    expect(await revoke(a, b.sessionId)).toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    await confirmAt(a.sessionId, new Date(Date.now() - 6 * 60_000));
    expect(await revoke(a, b.sessionId)).toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    expect((await row(b.sessionId))!.revocada_en).toBeNull();
    expect(await claims()).toBe(0);
  });

  it('con la reautenticación real revoca otra sesión sin borrar la fila y la inutiliza', async () => {
    const a = await h.login();
    const b = await h.login();
    const reauth = new SessionReauthentication({
      runner: h.runner,
      identities: new PostgresSessionIdentityRepository(),
      passwords: h.passwords,
      limiter: new CredentialAttemptLimiter(),
    });
    expect(
      (
        await reauth.confirm(
          await h.authenticate(a.accessToken),
          PASSWORD,
          randomUUID(),
        )
      ).kind,
    ).toBe('confirmed');
    expect(await revoke(a, b.sessionId)).toEqual({
      kind: 'revoked',
      replayed: false,
    });
    const stored = (await row(b.sessionId))!;
    expect(stored.revocada_en).not.toBeNull();
    expect(stored.identidad_confirmada_en).toBeNull();
    expect((await h.verifier.verify(`Bearer ${b.accessToken}`)).ok).toBe(false);
    expect(
      (
        await h.refreshApp.refresh(
          { refreshToken: b.refreshToken },
          randomUUID(),
        )
      ).status,
    ).toBe(401);
    expect((await h.authenticate(a.accessToken)).sessionId).toBe(a.sessionId);
  });

  it('una sesión ajena o inexistente responde igual y no se modifica', async () => {
    const a = await confirmed();
    const foreign = await h.login(OTHER_EMAIL);
    const first = await revoke(a, foreign.sessionId);
    const second = await revoke(a, randomUUID());
    expect(first).toEqual({ kind: 'rejected', code: 'RESOURCE_NOT_FOUND' });
    expect(second).toEqual(first);
    expect((await row(foreign.sessionId))!.revocada_en).toBeNull();
    expect(await claims()).toBe(0);
  });

  it('una sesión propia ya revocada o vencida es 404', async () => {
    const a = await confirmed();
    const b = await h.login();
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [b.sessionId],
      ],
    ]);
    expect(await revoke(a, b.sessionId)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
  });

  it('límite exacto de cinco minutos: a los 5:00 ya no vale, un milisegundo antes sí', async () => {
    const a = await h.login();
    const b = await h.login();
    const c = await h.login();
    const T = new Date(Date.now() + 2000);
    clockNow = () => T;
    await confirmAt(a.sessionId, new Date(T.getTime() - 300_000));
    expect(await revoke(a, b.sessionId)).toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    await confirmAt(a.sessionId, new Date(T.getTime() - 299_999));
    expect(await revoke(a, c.sessionId)).toEqual({
      kind: 'revoked',
      replayed: false,
    });
    await confirmAt(a.sessionId, new Date(T.getTime() + 1));
    const d = await h.login();
    expect(await revoke(a, d.sessionId)).toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
  });

  it('una confirmación que vence mientras la solicitud espera el bloqueo no se acepta', async () => {
    const a = await h.login();
    const b = await h.login();
    const c = await h.login();
    const blocker = await h.operator.connect();
    try {
      // Expires in about half a second; the account lock is held longer than that.
      await confirmAt(a.sessionId, new Date(Date.now() - 299_500));
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        [PLAYER_ID],
      );
      const waiting = revoke(a, b.sessionId);
      await new Promise((r) => setTimeout(r, 1200));
      await blocker.query('COMMIT');
      expect(await waiting).toEqual({
        kind: 'rejected',
        code: 'REAUTHENTICATION_REQUIRED',
      });
      expect((await row(b.sessionId))!.revocada_en).toBeNull();
      // Control: the same wait with a fresh confirmation succeeds.
      await confirmAt(a.sessionId, new Date());
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        [PLAYER_ID],
      );
      const control = revoke(a, c.sessionId);
      await new Promise((r) => setTimeout(r, 600));
      await blocker.query('COMMIT');
      expect(await control).toEqual({ kind: 'revoked', replayed: false });
    } finally {
      blocker.release();
    }
  });

  it('una solicitud rechazada no deja la clave reclamada: se puede repetir después de confirmar', async () => {
    const a = await h.login();
    const b = await h.login();
    const key = randomUUID();
    expect(await revoke(a, b.sessionId, key)).toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
    expect(await claims()).toBe(0);
    await confirmAt(a.sessionId, new Date());
    expect(await revoke(a, b.sessionId, key)).toEqual({
      kind: 'revoked',
      replayed: false,
    });
  });

  describe('sesión actual', () => {
    it('se revoca sin guardar repetición; el acceso y la renovación posteriores fallan', async () => {
      const a = await confirmed();
      expect(await revoke(a, a.sessionId)).toEqual({
        kind: 'revoked',
        replayed: false,
      });
      const stored = (await row(a.sessionId))!;
      expect(stored.revocada_en).not.toBeNull();
      expect(await claims()).toBe(0);
      expect((await h.verifier.verify(`Bearer ${a.accessToken}`)).ok).toBe(
        false,
      );
      expect(
        (
          await h.refreshApp.refresh(
            { refreshToken: a.refreshToken },
            randomUUID(),
          )
        ).status,
      ).toBe(401);
    });
    it('un reintento con la misma clave no revive la sesión: el servicio la rechaza', async () => {
      const a = await confirmed();
      const player = await h.authenticate(a.accessToken);
      const key = randomUUID();
      await service.revoke(player, a.sessionId, key, randomUUID());
      expect(
        await service.revoke(player, a.sessionId, key, randomUUID()),
      ).toEqual({ kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' });
      expect((await row(a.sessionId))!.revocada_en).not.toBeNull();
    });
    it('también exige confirmación reciente', async () => {
      const a = await h.login();
      expect(await revoke(a, a.sessionId)).toEqual({
        kind: 'rejected',
        code: 'REAUTHENTICATION_REQUIRED',
      });
      expect((await h.verifier.verify(`Bearer ${a.accessToken}`)).ok).toBe(
        true,
      );
    });
  });

  describe('idempotencia', () => {
    it('la misma clave y solicitud devuelve la repetición sin repetir el efecto', async () => {
      const a = await confirmed();
      const b = await h.login();
      const key = randomUUID();
      expect(await revoke(a, b.sessionId, key)).toEqual({
        kind: 'revoked',
        replayed: false,
      });
      const when = (await row(b.sessionId))!.revocada_en;
      expect(await revoke(a, b.sessionId, key)).toEqual({
        kind: 'revoked',
        replayed: true,
      });
      expect((await row(b.sessionId))!.revocada_en).toEqual(when);
      expect(await claims()).toBe(1);
    });
    it('la repetición sigue disponible aunque la confirmación ya haya vencido', async () => {
      const a = await confirmed();
      const b = await h.login();
      const key = randomUUID();
      await revoke(a, b.sessionId, key);
      await confirmAt(a.sessionId, new Date(Date.now() - 10 * 60_000));
      expect(await revoke(a, b.sessionId, key)).toEqual({
        kind: 'revoked',
        replayed: true,
      });
    });
    it('la misma clave para otra sesión es conflicto y no toca la otra sesión', async () => {
      const a = await confirmed();
      const b = await h.login();
      const c = await h.login();
      const key = randomUUID();
      await revoke(a, b.sessionId, key);
      expect(await revoke(a, c.sessionId, key)).toEqual({
        kind: 'rejected',
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      expect((await row(c.sessionId))!.revocada_en).toBeNull();
    });
    it('dos solicitudes simultáneas con la misma clave: un efecto y una repetición', async () => {
      const a = await confirmed();
      const b = await h.login();
      const key = randomUUID();
      const results = await Promise.all([
        revoke(a, b.sessionId, key),
        revoke(a, b.sessionId, key),
      ]);
      expect(
        results.map((r) => (r.kind === 'revoked' ? r.replayed : r.code)).sort(),
      ).toEqual([false, true]);
      expect(await claims()).toBe(1);
    });
    it('dos claves distintas sobre la misma sesión: una revoca y la otra no la encuentra', async () => {
      const a = await confirmed();
      const b = await h.login();
      const results = await Promise.all([
        revoke(a, b.sessionId),
        revoke(a, b.sessionId),
      ]);
      expect(
        results.map((r) => (r.kind === 'revoked' ? 'ok' : r.code)).sort(),
      ).toEqual(['RESOURCE_NOT_FOUND', 'ok']);
    });
    it('revocar la sesión actual mientras otra solicitud de la misma sesión revoca otra termina coherente', async () => {
      const a = await confirmed();
      const b = await h.login();
      const results = await Promise.all([
        revoke(a, a.sessionId),
        revoke(a, b.sessionId),
      ]);
      expect(
        results.every(
          (r) => r.kind === 'revoked' || r.code === 'AUTHENTICATION_REQUIRED',
        ),
      ).toBe(true);
      expect((await row(a.sessionId))!.revocada_en).not.toBeNull();
    });
  });
});

/** Bounded wait until a backend is blocked on a lock in a query that matches `fragment`. */
async function waitForLockWait(fragment: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rowCount } = await h.operator.query(
      `SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE $1
      AND pid<>pg_backend_pid()`,
      [`%${fragment}%`],
    );
    if (rowCount) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('La solicitud no llegó a esperar el bloqueo.');
}

describe('recuperación de un resultado ya confirmado', () => {
  /** A (confirmed) revoked B with key K; the player is the one a guard would have produced. */
  async function scenario() {
    const a = await confirmed();
    const b = await h.login();
    const key = randomUUID();
    const player = await h.authenticate(a.accessToken);
    expect(
      await service.revoke(player, b.sessionId, key, randomUUID()),
    ).toEqual({
      kind: 'revoked',
      replayed: false,
    });
    const when = (await row(b.sessionId))!.revocada_en;
    return { a, b, key, player, when };
  }
  const retry = (
    s: Awaited<ReturnType<typeof scenario>>,
    target = s.b.sessionId,
    key = s.key,
  ) => service.revoke(s.player, target, key, randomUUID());
  const unchanged = async (s: Awaited<ReturnType<typeof scenario>>) => {
    expect((await row(s.b.sessionId))!.revocada_en).toEqual(s.when);
    expect(await claims()).toBe(1);
  };
  const unauthenticated = { kind: 'rejected', code: 'AUTHENTICATION_REQUIRED' };

  it.each([
    [
      'revocada',
      (id: string) =>
        h.asOperator([
          ['UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1', [id]],
        ]),
    ],
    [
      'vencida',
      (id: string) =>
        h.asOperator([
          [
            "UPDATE criterika.sesiones SET creada_en=now()-interval '40 days',expira_en=now()-interval '10 days' WHERE id=$1",
            [id],
          ],
        ]),
    ],
    [
      'de una cuenta en CANCELACION_EN_PROCESO',
      () =>
        h.asOperator([
          [
            "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
            [PLAYER_ID],
          ],
        ]),
    ],
  ])(
    'con la sesión solicitante %s después del guard, la repetición es 401',
    async (_n, break_) => {
      const s = await scenario();
      await break_(s.a.sessionId);
      expect(await retry(s)).toEqual(unauthenticated);
      await unchanged(s);
    },
  );

  it('lo mismo vale para la clave reutilizada con otro objetivo', async () => {
    const s = await scenario();
    const c = await h.login();
    await h.asOperator([
      [
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [s.a.sessionId],
      ],
    ]);
    expect(await retry(s, c.sessionId)).toEqual(unauthenticated);
    expect((await row(c.sessionId))!.revocada_en).toBeNull();
  });

  it('la transición entre el guard y el servicio, mientras espera el bloqueo, se detecta', async () => {
    const s = await scenario();
    const blocker = await h.operator.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT id FROM criterika.cuentas WHERE id=$1 FOR UPDATE',
        [PLAYER_ID],
      );
      const waiting = retry(s);
      await waitForLockWait('FROM criterika.cuentas WHERE id=$1 FOR UPDATE');
      await blocker.query(
        'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
        [s.a.sessionId],
      );
      await blocker.query('COMMIT');
      expect(await waiting).toEqual(unauthenticated);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    await unchanged(s);
  });

  it('control: con A activa y la confirmación vencida la repetición conserva el 204 sin otro efecto', async () => {
    const s = await scenario();
    await confirmAt(s.a.sessionId, new Date(Date.now() - 10 * 60_000));
    expect(await retry(s)).toEqual({ kind: 'revoked', replayed: true });
    await unchanged(s);
  });

  describe('vencimiento de la marca durante la espera del almacén', () => {
    /** The key row is locked elsewhere; the clock crosses `expira_en` while the claim waits. */
    async function crossing(afterWait: (expiry: Date) => Date) {
      const s = await scenario();
      const expiry = new Date(Date.now() + 60_000);
      await h.asOperator([
        [
          "UPDATE criterika.controles_idempotencia SET expira_en=$1 WHERE metodo='DELETE'",
          [expiry],
        ],
      ]);
      let waited = false;
      clockNow = () =>
        waited ? afterWait(expiry) : new Date(expiry.getTime() - 1000);
      const blocker = await h.operator.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          "SELECT id FROM criterika.controles_idempotencia WHERE metodo='DELETE' FOR UPDATE",
        );
        const waiting = retry(s);
        await waitForLockWait('FROM criterika.controles_idempotencia');
        waited = true;
        await blocker.query('COMMIT');
        return { s, result: await waiting };
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        blocker.release();
      }
    }
    it('si cruza el vencimiento (igualdad incluida) es STATE_CONFLICT y no hay efecto nuevo', async () => {
      const { s, result } = await crossing((e) => e);
      expect(result).toEqual({ kind: 'rejected', code: 'STATE_CONFLICT' });
      await unchanged(s);
    });
    it('control: con la marca todavía vigente tras la misma espera, repetición 204', async () => {
      const { s, result } = await crossing((e) => new Date(e.getTime() - 1));
      expect(result).toEqual({ kind: 'revoked', replayed: true });
      await unchanged(s);
    });
  });
});
