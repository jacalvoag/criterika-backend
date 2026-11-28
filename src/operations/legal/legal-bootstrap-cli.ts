import { parseArgs } from 'node:util';
import { NestFactory } from '@nestjs/core';
import { Mailer } from '@nestjs/mail';
import {
  RegistrationInfrastructureModule,
  REGISTRATION_SETTINGS,
} from '../../infrastructure/registration/registration-infrastructure.module.js';
import type { RegistrationSettings } from '../../config/registration-settings.js';
import { adminCommand, adminOperatorPool } from '../admin/admin-command.js';
import { hiddenInput } from '../hidden-input.js';
import {
  loadLegalPackage,
  legalPackageReport,
  LegalBootstrapError,
} from './legal-package.js';
import { InitialLegalPublisher } from './publish-initial-legal.js';
import { provisionErrorCode } from '../admin/provision-admin-cli.js';

export async function legalBootstrapCli(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      bundle: { type: 'string' },
      roster: { type: 'string' },
      email: { type: 'string' },
      operator: { type: 'string' },
      apply: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (!values.bundle)
    throw new LegalBootstrapError('LEGAL_BUNDLE_ARGUMENT_REQUIRED');
  const bundle = loadLegalPackage(values.bundle);
  const report = legalPackageReport(bundle);
  console.log(JSON.stringify(report));
  if (!values.apply) throw new LegalBootstrapError('LEGAL_APPLY_REQUIRED');
  if (report.status !== 'ready')
    throw new LegalBootstrapError('LEGAL_REVIEW_REQUIRED');
  const common = ['roster', 'email', 'operator'] as const;
  if (common.some((name) => !values[name]))
    throw new LegalBootstrapError('LEGAL_ACTOR_ARGUMENTS_REQUIRED');
  const command = adminCommand(
    common.flatMap((name) => ['--' + name, values[name]!]),
  );
  console.log(
    `Publicación inicial por ${command.target.nombre}. Huella del paquete: ${bundle.fingerprint}`,
  );
  const phrase = await hiddenInput(
    `Escribe PUBLICAR ${bundle.version} para continuar: `,
  );
  if (phrase !== `PUBLICAR ${bundle.version}`)
    throw new LegalBootstrapError('LEGAL_PUBLICATION_CANCELLED');
  let operatorPassword = await hiddenInput(
    'Contraseña del operador PostgreSQL: ',
  );
  let password = await hiddenInput(
    'Contraseña actual de la cuenta administrativa: ',
  );
  const pool = adminOperatorPool(command, operatorPassword);
  let app:
    | Awaited<ReturnType<typeof NestFactory.createApplicationContext>>
    | undefined;
  try {
    try {
      app = await NestFactory.createApplicationContext(
        RegistrationInfrastructureModule,
        { logger: false, abortOnError: false },
      );
    } catch {
      throw new LegalBootstrapError('LEGAL_INFRASTRUCTURE_UNAVAILABLE');
    }
    const mailer = app.get(Mailer),
      settings = app.get<RegistrationSettings>(REGISTRATION_SETTINGS);
    const publisher = new InitialLegalPublisher(pool, settings.privacy, {
      send: (to, code) =>
        mailer.send({
          to,
          subject:
            'Criterika: confirma la publicación inicial de documentos legales',
          text: `El código para publicar inicialmente términos y aviso, versión ${bundle.version}, es ${code}. Paquete SHA-256: ${bundle.fingerprint}. Introdúcelo solo en el comando local que iniciaste. La autenticación reciente debe seguir vigente dentro de cinco minutos; el código caduca como máximo en diez minutos. No es un código de registro ni de acceso administrativo. Si no reconoces esta operación, no lo utilices.`,
        }),
    });
    let attempt = 0;
    const result = await publisher.publish(
      bundle,
      { administradores: command.roster },
      command.email,
      password,
      (remaining) => {
        console.log(
          attempt++
            ? 'Código inválido; máximo cinco intentos.'
            : 'SMTP aceptó el correo de confirmación de publicación.',
        );
        return hiddenInput(
          'Código de publicación recibido: ',
          AbortSignal.timeout(Math.max(1, Math.ceil(remaining))),
        );
      },
    );
    console.log(JSON.stringify(result));
  } finally {
    operatorPassword = password = '';
    try {
      await app?.close();
    } finally {
      await pool.end();
    }
  }
}

export function legalBootstrapError(error: unknown) {
  return error instanceof LegalBootstrapError
    ? error.code
    : provisionErrorCode(error);
}
