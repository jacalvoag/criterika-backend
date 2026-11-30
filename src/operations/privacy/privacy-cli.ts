import { writePrivateExport } from './private-exports.js';
import { createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { AdminSessionVerifier } from '../../modules/security/admin-session-verifier.js';
import { PostgresSessionAccessRepository } from '../../modules/security/repositories/session-access.repository.js';
import { purgeSettings } from '../maintenance/purge-settings.js';
import {
  assertMaintenanceRole,
  createMaintenancePool,
} from '../maintenance/purge-worker.js';
import { hiddenInput } from '../hidden-input.js';
import { PrivacyCases } from './privacy-cases.js';
import { ConservationHolds } from './conservation-holds.js';
import { PersonalExport } from './personal-export.js';
import { AwsCli } from '../../infrastructure/storage/aws-cli.js';
import { S3PrivateDocuments } from '../../infrastructure/storage/s3-private-documents.js';
import { PrivacyOperationError } from './admin-authorization.js';
/** Private command document holds case fields. Token/password never comes from argv. */
export async function privacyCli(args: string[]) {
  if (args.length !== 2 || args[0] !== '--request')
    throw new PrivacyOperationError('REQUEST_FILE_REQUIRED');
  const raw: unknown = JSON.parse(await readFile(args[1]!, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new PrivacyOperationError('INVALID_REQUEST');
  const input = raw as Record<string, unknown>;
  const pool = createMaintenancePool(purgeSettings(process.env).database);
  try {
    await assertMaintenanceRole(pool);
    const settings = await operatorTokenSettings(),
      runner = new TransactionRunner(pool);
    let token = await hiddenInput(
      'Access token administrativo (confirmación de identidad reciente): ',
    );
    const identity = await new AdminSessionVerifier(
      {
        publicKey: createPublicKey(settings.publicKey),
        issuer: settings.jwtIssuer,
        audience: settings.jwtAdminAudience,
        keyId: settings.jwtKeyId,
      },
      runner,
      new PostgresSessionAccessRepository(),
    ).verify('Bearer ' + token);
    token = '';
    if (!identity.ok)
      throw new PrivacyOperationError('ADMIN_AUTHENTICATION_REQUIRED');
    const admin = identity.admin,
      cases = new PrivacyCases(runner),
      holds = new ConservationHolds(runner);
    switch (input.action) {
      case 'receive':
        return await cases.receive(
          admin,
          input as unknown as Parameters<PrivacyCases['receive']>[1],
        );
      case 'verify':
        return await cases.verifyIdentity(
          admin,
          String(input.caseId),
          String(input.reason),
          undefined,
          // External cases: the holder account the operator attests.
          input.accountId === undefined ? undefined : String(input.accountId),
        );
      case 'resolve':
        if (typeof input.approve !== 'boolean')
          throw new PrivacyOperationError('INVALID_REQUEST');
        return await cases.resolve(
          admin,
          String(input.caseId),
          String(input.reason),
          input.approve,
        );
      case 'execute':
        return await cases.execute(
          admin,
          String(input.caseId),
          String(input.notificationEvidence),
        );
      case 'access-delivered':
        return await cases.confirmAccessDelivery(
          admin,
          String(input.caseId),
          String(input.reason),
        );
      case 'provider-receipt':
        return await cases.providerReceipt(
          admin,
          String(input.jobId),
          await readFile(String(input.receiptFile)),
        );
      case 'hold':
        return await holds.apply(admin, {
          category: input.category as Parameters<
            ConservationHolds['apply']
          >[1]['category'],
          resourceId: String(input.resourceId),
          reason: String(input.reason),
          expiresAt: new Date(String(input.expiresAt)),
        });
      case 'lift':
        return await holds.lift(
          admin,
          String(input.holdId),
          String(input.reason),
        );
      case 'export': {
        if (!process.env.PRIVACY_EXPORT_DIRECTORY)
          throw new PrivacyOperationError('EXPORT_OUTPUT_REQUIRED');
        const objects = new S3PrivateDocuments(
          new AwsCli(
            process.env.AWS_REGION ?? '',
            process.env.PRIVACY_S3_TEST_ENDPOINT,
            process.env.AWS_CLI_BIN ?? 'aws',
          ),
          process.env.PRIVACY_S3_BUCKET ?? '',
          process.env.PRIVACY_S3_PREFIX ?? 'privacy/',
        );
        const data = await new PersonalExport(runner, objects).ofCase(
          admin,
          String(input.caseId),
        );
        const exportId = await writePrivateExport(
          process.env.PRIVACY_EXPORT_DIRECTORY!,
          data,
        );
        // Delivery remains a separate recorded action: merely writing a file is not notification.
        return { status: 'EXPORTED_PRIVATE', exportId, deleteWithinHours: 24 };
      }
      default:
        throw new PrivacyOperationError('UNKNOWN_PRIVACY_ACTION');
    }
  } finally {
    await pool.end();
  }
}

async function operatorTokenSettings() {
  const required = (name: string) => {
    const value = process.env[name];
    if (!value?.trim())
      throw new PrivacyOperationError(
        'ADMIN_VERIFICATION_CONFIGURATION_MISSING',
      );
    return value;
  };
  const audience = process.env.JWT_ADMIN_AUDIENCE ?? 'criterika-admin';
  if (audience === required('JWT_AUDIENCE'))
    throw new PrivacyOperationError('ADMIN_VERIFICATION_CONFIGURATION_INVALID');
  return {
    publicKey: await readFile(required('JWT_PUBLIC_KEY_FILE'), 'utf8'),
    jwtIssuer: required('JWT_ISSUER'),
    jwtAdminAudience: audience,
    jwtKeyId: required('JWT_KEY_ID'),
  };
}
