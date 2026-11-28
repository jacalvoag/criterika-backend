import { NestFactory } from '@nestjs/core';
import { Mailer } from '@nestjs/mail';
import { RegistrationInfrastructureModule } from '../../infrastructure/registration/registration-infrastructure.module.js';
import { hiddenInput } from '../hidden-input.js';
import { adminCommand, adminOperatorPool } from './admin-command.js';
import { AdminEmailVerifier } from './verify-admin-email.js';
import { AdminProvisionError } from './admin-roster.js';

export async function verifyAdminEmailCli(args: string[]) {
  const command = adminCommand(args);
  console.log(
    `Verificar correo inicial de ${command.target.nombre}: ${command.email}`,
  );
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
      // Reuse the validated SMTP provider and its mandatory TLS, timeouts and no-retry policy.
      app = await NestFactory.createApplicationContext(
        RegistrationInfrastructureModule,
        {
          logger: false,
          abortOnError: false,
        },
      );
    } catch {
      throw new AdminProvisionError('ADMIN_EMAIL_INFRASTRUCTURE_UNAVAILABLE');
    }
    const mailer = app.get(Mailer);
    const verifier = new AdminEmailVerifier(pool, {
      send: (to, code) =>
        mailer.send({
          to,
          subject: 'Criterika: verifica tu correo administrativo',
          text: `Tu código para confirmar inicialmente el correo administrativo de Criterika es ${code}. Caduca en 10 minutos. Introdúcelo únicamente en el comando local que iniciaste; no lo compartas por chat. Este mensaje no inicia una sesión ni cambia tu contraseña. Si no solicitaste esta verificación, contacta al equipo responsable.`,
        }),
    });
    let attempt = 0;
    const result = await verifier.verify(
      { administradores: command.roster },
      command.email,
      password,
      (remaining) => {
        if (attempt++ === 0)
          console.log(
            'SMTP aceptó el correo. Revisa tu bandeja y spam; el código no se mostrará aquí.',
          );
        else
          console.log(
            'Código inválido. Se permiten como máximo cinco intentos.',
          );
        return hiddenInput(
          'Código recibido por correo: ',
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
