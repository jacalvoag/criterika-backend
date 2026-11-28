import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { RegistrationPasswords } from '../../infrastructure/registration/registration-crypto.js';
import { isRegistrationPasswordLengthValid } from '../../modules/auth/registration-password.js';
import { normalizeRegistrationEmail } from '../../modules/auth/registration-email.js';
import { AdminProvisionError, parseAdminRoster } from './admin-roster.js';

/** Offline operator task. The pool must already use the authorized maintenance role. */
export class AdminProvisioner {
  private readonly runner: TransactionRunner;
  constructor(
    pool: Pool,
    private readonly passwords = new RegistrationPasswords(),
  ) {
    this.runner = new TransactionRunner(pool);
  }

  async create(rosterInput: unknown, email: string, password: string) {
    const roster = parseAdminRoster(rosterInput);
    const target = roster.find(
      (item) => item.correo === normalizeRegistrationEmail(email),
    );
    if (!target) throw new AdminProvisionError('ADMIN_NOT_IN_ROSTER');
    if (!isRegistrationPasswordLengthValid(password))
      throw new AdminProvisionError('ADMIN_PASSWORD_INVALID');
    // Expensive hashing happens before BEGIN and never while holding SQL locks.
    const hash = await this.passwords.hash(password);
    return this.runner.run(
      {
        tipo: 'MANTENIMIENTO',
        requestId: randomUUID(),
        motivo:
          'Aprovisionamiento inicial de cuenta administrativa predefinida.',
      },
      async (tx) => {
        // Same lock used by proteger_cuenta: parallel operators cannot exceed the limit.
        await tx.query('SELECT pg_advisory_xact_lock(763151,3)');
        const existing = await tx.query<{ correo_normalizado: string }>(
          "SELECT correo_normalizado FROM criterika.cuentas WHERE rol='ADMINISTRADOR'",
        );
        if (
          existing.rows.some(
            (row) =>
              !roster.some((item) => item.correo === row.correo_normalizado),
          )
        )
          throw new AdminProvisionError('ADMIN_ROSTER_CONFLICT');
        const { rows } = await tx.query<{
          id: string;
          rol: string;
          nombre: string;
          apellidos: string | null;
          situacion_operativa: string;
          confirmed: boolean;
        }>(
          `SELECT id,rol,nombre,apellidos,situacion_operativa,
          correo_confirmado_en IS NOT NULL AS confirmed
          FROM criterika.cuentas WHERE correo_normalizado=$1 FOR UPDATE`,
          [target.correo],
        );
        const found = rows[0];
        if (found) {
          if (
            found.rol !== 'ADMINISTRADOR' ||
            found.nombre !== target.nombre ||
            found.apellidos !== target.apellidos ||
            found.situacion_operativa !== 'HABILITADA'
          )
            throw new AdminProvisionError('ADMIN_ACCOUNT_CONFLICT');
          // Rerun never replaces a password, a confirmation or an existing identity.
          return {
            status: 'existing' as const,
            id: found.id,
            emailConfirmed: found.confirmed,
          };
        }
        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO criterika.cuentas
          (rol,correo_normalizado,correo_presentacion,contrasena_hash,nombre,apellidos)
          VALUES('ADMINISTRADOR',$1,$1,$2,$3,$4) RETURNING id`,
          [target.correo, hash, target.nombre, target.apellidos],
        );
        // correo_confirmado_en stays NULL. Creation is not verification of the mailbox.
        return {
          status: 'created' as const,
          id: inserted.rows[0].id,
          emailConfirmed: false,
        };
      },
    );
  }
}
