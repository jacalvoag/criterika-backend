/** Shared wiring for the draft-writing persistence tests; local disposable PostgreSQL only. */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { IdempotencyStore } from '../../../src/database/idempotency-store.js';
import {
  AdminLegalDraftService,
  type DraftWriteResult,
} from '../../../src/modules/legal/admin-legal-draft.service.js';
import { PostgresAdminLegalReadRepository } from '../../../src/modules/legal/repositories/admin-legal-read.repository.js';
import { PostgresLegalDraftRepository } from '../../../src/modules/legal/repositories/legal-draft.repository.js';
import { PostgresLegalPublicationRepository } from '../../../src/modules/legal/repositories/legal-publication.repository.js';
import type { LegalDraftInput } from '../../../src/modules/legal/repositories/legal-document.types.js';
import { AdminSessionVerifier } from '../../../src/modules/security/admin-session-verifier.js';
import { AdminSessionsService } from '../../../src/modules/security/admin-sessions.service.js';
import { authHarness } from './auth-harness.js';

export const h = authHarness();
export const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
export const TERMS_ID = '00000000-0000-4000-8000-000000000101';
export const PRIVACY_ID = '00000000-0000-4000-8000-000000000102';
const sessions = new AdminSessionsService(h.sessionRepo, h.signer);
const idempotency = new IdempotencyStore(
  Buffer.alloc(32, 31),
  Buffer.alloc(32, 32),
);
const drafts = new PostgresLegalDraftRepository();
const reads = new PostgresAdminLegalReadRepository();
export const publication = new PostgresLegalPublicationRepository({
  responsibleName: 'Responsable ficticio',
  contactEmail: 'ficticio@example.invalid',
  postalAddress: 'Domicilio ficticio',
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
const ROUTE = '/api/v1/admin/legal/documents';
export const UNICODE = ` # Título 😀\r\n\r\n  é con espacios  \t\n\n${'x'.repeat(40)} `;

export const draft = (
  over: Partial<LegalDraftInput> = {},
): LegalDraftInput => ({
  tipo: 'AVISO_PRIVACIDAD',
  version: 'borrador-1',
  contenidoMarkdown: UNICODE,
  tipoCambio: 'CONTRACTUAL',
  finalidades: [
    { id: 'ayuda', descripcion: '  Descripción  Ñ 😀  ', necesaria: true },
    { id: 'analitica_basica', descripcion: 'Beta ficticia', necesaria: true },
  ],
  ...over,
});
export const terms = (over: Partial<LegalDraftInput> = {}): LegalDraftInput =>
  draft({ tipo: 'TERMINOS', version: 'terminos-1', finalidades: [], ...over });

interface Hooks {
  clock?: () => Date;
  afterPersist?: () => Promise<void>;
  beforeConfirm?: () => Promise<void>;
}
export function build(hooks: Hooks = {}) {
  return new AdminLegalDraftService({
    runner: h.runner,
    sessions: h.access,
    drafts: {
      create: async (tx, input) => {
        const result = await drafts.create(tx, input);
        await hooks.afterPersist?.();
        return result;
      },
      replace: async (tx, id, version, input) => {
        const result = await drafts.replace(tx, id, version, input);
        await hooks.afterPersist?.();
        return result;
      },
    },
    idempotency: {
      claim: (...args) => idempotency.claim(...args),
      confirm: async (...args) => {
        await hooks.beforeConfirm?.();
        return idempotency.confirm(...args);
      },
    },
    clock: hooks.clock,
  });
}
export async function admin(accountId = ADMIN_ID) {
  const issued = await h.runner.run(
    { tipo: 'SISTEMA', requestId: randomUUID() },
    (tx) => sessions.issueForAdmin(tx, accountId, new Date()),
  );
  const result = await verifier.verify(`Bearer ${issued.accessToken}`);
  if (!result.ok) throw new Error('sin sesión de administrador');
  return { issued, admin: result.admin };
}
export const key = () => randomUUID();
export const saved = (r: DraftWriteResult) => {
  if (r.kind !== 'saved') throw new Error(JSON.stringify(r));
  return r;
};
export const rejected = (code: string) => ({ kind: 'rejected', code });
export const labelLockSql = (tipo: string, version: string) =>
  `SELECT pg_advisory_xact_lock(hashtextextended('criterika:legal:label:${tipo}:${version}',0))`;

const TABLES = [
  'versiones_documentos_legales',
  'documento_finalidades',
  'finalidades',
  'controles_idempotencia',
  'eventos_auditoria',
  'aceptaciones_legales',
];
export const snapshot = async () =>
  Promise.all(
    TABLES.map(
      async (t) =>
        (await h.operator.query(`SELECT * FROM criterika."${t}" ORDER BY 1`))
          .rows,
    ),
  );
export const audit = async (requestId: string) =>
  (
    await h.operator.query(
      `SELECT actor_tipo,administrador_id,accion,recurso_tipo FROM criterika.eventos_auditoria
       WHERE request_id=$1 ORDER BY recurso_tipo,accion,id`,
      [requestId],
    )
  ).rows as {
    actor_tipo: string;
    administrador_id: string;
    accion: string;
    recurso_tipo: string;
  }[];
export const count = async (table: string) =>
  (
    await h.operator.query(
      `SELECT count(*)::int AS n FROM criterika."${table}"`,
    )
  ).rows[0].n as number;
export const stored = async (id: string) => {
  const result = await h.runner.run(
    { tipo: 'ADMINISTRADOR', actorId: ADMIN_ID, requestId: randomUUID() },
    (tx) => reads.get(tx, id),
  );
  if (!result) throw new Error('sin documento');
  return result;
};

/** A second connection holds a lock; the call under test must be seen waiting on it by PID. */
export async function holdLock<T>(
  lockSql: string,
  lockParams: unknown[],
  during: (blocker: PoolClient, pending: () => Promise<unknown>) => Promise<T>,
  start: () => Promise<unknown>,
) {
  const blocker = await h.operator.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      "SELECT criterika.establecer_contexto('SISTEMA',NULL,gen_random_uuid(),NULL)",
    );
    await blocker.query(lockSql, lockParams);
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0]
      .pid as number;
    const promise = start();
    promise.catch(() => undefined);
    const deadline = Date.now() + 5000;
    for (;;) {
      const { rows } = await h.operator.query(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [pid],
      );
      if (rows[0].n > 0) break;
      if (Date.now() > deadline) throw new Error('sin espera de bloqueo');
      await new Promise((r) => setTimeout(r, 25));
    }
    return await during(blocker, () => promise);
  } finally {
    await blocker.query('ROLLBACK').catch(() => undefined);
    blocker.release();
  }
}
