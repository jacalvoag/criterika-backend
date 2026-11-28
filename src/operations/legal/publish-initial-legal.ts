import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { RegistrationPasswords } from '../../infrastructure/registration/registration-crypto.js';
import { BootstrapAdminEmailRepository } from '../admin/admin-email.repository.js';
import { BootstrapEmailCode } from '../admin/bootstrap-email-code.js';
import type { AdminEmailDelivery } from '../admin/verify-admin-email.js';
import { PostgresLegalDraftRepository } from '../../modules/legal/repositories/legal-draft.repository.js';
import { PostgresLegalPublicationRepository } from '../../modules/legal/repositories/legal-publication.repository.js';
import { loadAdminLegalDocument } from '../../modules/legal/repositories/admin-legal-read.repository.js';
import type { RegistrationPrivacyConfiguration } from '../../modules/legal/repositories/legal-privacy.configuration.js';
import { isPrivacyConfigured } from '../../modules/legal/repositories/legal-privacy.configuration.js';
import { isRegistrationPasswordLengthValid } from '../../modules/auth/registration-password.js';
import { normalizeRegistrationEmail } from '../../modules/auth/registration-email.js';
import { parseAdminRoster } from '../admin/admin-roster.js';
import {
  LegalBootstrapError,
  legalPackageReport,
  type LegalPackage,
  assertLegalPackageIntegrity,
} from './legal-package.js';

export class InitialLegalPublisher {
  private readonly runner: TransactionRunner;
  constructor(
    pool: Pool,
    private readonly privacy: RegistrationPrivacyConfiguration,
    private readonly delivery: AdminEmailDelivery,
    private readonly passwords = new RegistrationPasswords(),
    private readonly codes = () => new BootstrapEmailCode(),
    private readonly clock = () => performance.now(),
  ) {
    this.runner = new TransactionRunner(pool);
  }

  async publish(
    bundle: LegalPackage,
    rosterInput: unknown,
    email: string,
    password: string,
    readCode: (remaining: number) => Promise<string>,
  ) {
    // Own immutable snapshot: caller callbacks cannot change what the operator reviewed.
    bundle = structuredClone(bundle);
    assertLegalPackageIntegrity(bundle);
    if (legalPackageReport(bundle).status !== 'ready')
      throw new LegalBootstrapError('LEGAL_REVIEW_REQUIRED');
    if (!isPrivacyConfigured(this.privacy))
      throw new LegalBootstrapError('LEGAL_PRIVACY_CONFIGURATION_MISSING');
    email = normalizeRegistrationEmail(email);
    if (!parseAdminRoster(rosterInput).some((p) => p.correo === email))
      throw new LegalBootstrapError('LEGAL_ACTOR_NOT_IN_ROSTER');
    const accounts = new BootstrapAdminEmailRepository();
    const observed = await this.runner.run(
      { tipo: 'MANTENIMIENTO', requestId: randomUUID() },
      (tx) => accounts.find(tx, email),
    );
    if (
      !observed?.confirmed ||
      !isRegistrationPasswordLengthValid(password) ||
      !(await this.passwords.verify(password, observed.passwordHash))
    )
      throw new LegalBootstrapError('LEGAL_ACTOR_AUTHENTICATION_REQUIRED');
    const authDeadline = this.clock() + 300000;
    const challenge = this.codes();
    try {
      try {
        await challenge.deliver((code) => this.delivery.send(email, code));
      } catch {
        throw new LegalBootstrapError('LEGAL_APPROVAL_DELIVERY_FAILED');
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        const remaining = Math.min(
          challenge.remainingMilliseconds(),
          authDeadline - this.clock(),
        );
        if (remaining <= 0)
          throw new LegalBootstrapError('LEGAL_APPROVAL_EXPIRED');
        let code: string;
        try {
          code = await readCode(remaining);
        } catch (error) {
          if (
            challenge.remainingMilliseconds() <= 0 ||
            this.clock() >= authDeadline
          )
            throw new LegalBootstrapError('LEGAL_APPROVAL_EXPIRED');
          throw error;
        }
        const result = challenge.accept(code);
        code = '';
        if (result === 'verified')
          return await this.runner.run(
            {
              tipo: 'ADMINISTRADOR',
              actorId: observed.id,
              requestId: randomUUID(),
              motivo: bundle.motivo,
            },
            async (tx) => {
              const { rowCount } = await tx.query(
                `SELECT id FROM criterika.cuentas WHERE id=$1 AND correo_normalizado=$2
            AND contrasena_hash=$3 AND rol='ADMINISTRADOR' AND situacion_operativa='HABILITADA'
            AND correo_confirmado_en IS NOT NULL FOR UPDATE`,
                [observed.id, email, observed.passwordHash],
              );
              if (rowCount !== 1)
                throw new LegalBootstrapError('LEGAL_ACTOR_CHANGED');
              // Lock labels before the legal-selection lock, matching draft/publication order.
              for (const document of bundle.documents)
                await tx.query(
                  "SELECT pg_advisory_xact_lock(hashtextextended('criterika:legal:label:' || $1::text || ':' || $2::text,0))",
                  [document.tipo, document.version],
                );
              await tx.query(
                "SELECT pg_advisory_xact_lock(hashtextextended('criterika:legal:current:v1',0))",
              );
              this.checkProof(challenge, authDeadline);
              const existing = await tx.query<{ id: string }>(
                'SELECT id FROM criterika.versiones_documentos_legales ORDER BY tipo,id FOR UPDATE',
              );
              if (existing.rowCount)
                return this.replay(
                  tx,
                  bundle,
                  existing.rows.map((r) => r.id),
                  challenge,
                  authDeadline,
                );
              const drafts = new PostgresLegalDraftRepository(),
                publication = new PostgresLegalPublicationRepository(
                  this.privacy,
                );
              const notice = bundle.documents.find(
                (d) => d.tipo === 'AVISO_PRIVACIDAD',
              )!;
              for (const purpose of notice.finalidades) {
                const { rows } = await tx.query<{
                  descripcion_base: string;
                  necesaria: boolean;
                }>(
                  'SELECT descripcion_base,necesaria FROM criterika.finalidades WHERE codigo=$1',
                  [purpose.id],
                );
                if (
                  rows[0] &&
                  (!rows[0].necesaria ||
                    rows[0].descripcion_base !== purpose.descripcion)
                )
                  throw new LegalBootstrapError('LEGAL_PURPOSE_CONFLICT');
              }
              const staged = [];
              for (const document of bundle.documents) {
                const draft = await drafts.create(tx, document);
                if (draft.kind !== 'saved')
                  throw new LegalBootstrapError('LEGAL_INITIAL_STATE_CONFLICT');
                staged.push(draft.document);
              }
              const {
                rows: [{ now }],
              } = await tx.query<{ now: Date }>(
                'SELECT clock_timestamp() AS now',
              );
              const published = [];
              for (const document of staged) {
                const result = await publication.publish(
                  tx,
                  document.id,
                  document.versionRecurso,
                  true,
                  () => now,
                );
                if (result.kind !== 'saved')
                  throw new LegalBootstrapError('LEGAL_PUBLICATION_REJECTED');
                published.push({
                  id: result.document.id,
                  tipo: result.document.tipo,
                  sha256: result.document.sha256,
                });
              }
              this.checkProof(challenge, authDeadline);
              return {
                status: 'published' as const,
                fingerprint: bundle.fingerprint,
                documents: published,
              };
            },
          );
        if (result === 'expired')
          throw new LegalBootstrapError('LEGAL_APPROVAL_EXPIRED');
        if (result !== 'invalid')
          throw new LegalBootstrapError('LEGAL_APPROVAL_REJECTED');
      }
      throw new LegalBootstrapError('LEGAL_APPROVAL_REJECTED');
    } finally {
      challenge.close();
    }
  }
  private checkProof(challenge: BootstrapEmailCode, authDeadline: number) {
    if (!challenge.valid() || this.clock() >= authDeadline)
      throw new LegalBootstrapError('LEGAL_APPROVAL_EXPIRED');
  }
  private async replay(
    tx: PoolClient,
    bundle: LegalPackage,
    ids: string[],
    challenge: BootstrapEmailCode,
    authDeadline: number,
  ) {
    if (ids.length !== 2)
      throw new LegalBootstrapError('LEGAL_INITIAL_STATE_CONFLICT');
    const found = [];
    for (const id of ids) found.push(await loadAdminLegalDocument(tx, id));
    for (let i = 0; i < bundle.documents.length; i++) {
      const expected = bundle.documents[i],
        actual = found.find((d) => d?.tipo === expected.tipo);
      if (
        !actual?.publicadoEn ||
        !actual.vigente ||
        actual.version !== bundle.version ||
        actual.contenidoMarkdown !== expected.contenidoMarkdown ||
        actual.sha256 !== bundle.hashes[i] ||
        !actual.requiereAceptacion ||
        actual.tipoCambio !== 'CONTRACTUAL' ||
        JSON.stringify(
          [...actual.finalidades]
            .sort((a, b) => a.id.localeCompare(b.id))
            .map((p) => [p.id, p.descripcion, p.necesaria]),
        ) !==
          JSON.stringify(
            [...expected.finalidades]
              .sort((a, b) => a.id.localeCompare(b.id))
              .map((p) => [p.id, p.descripcion, p.necesaria]),
          )
      )
        throw new LegalBootstrapError('LEGAL_INITIAL_STATE_CONFLICT');
    }
    this.checkProof(challenge, authDeadline);
    return {
      status: 'already_published' as const,
      fingerprint: bundle.fingerprint,
      documents: found.map((d) => ({
        id: d!.id,
        tipo: d!.tipo,
        sha256: d!.sha256,
      })),
    };
  }
}
