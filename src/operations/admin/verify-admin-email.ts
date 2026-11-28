import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { TransactionRunner } from '../../database/transaction-runner.js';
import { RegistrationPasswords } from '../../infrastructure/registration/registration-crypto.js';
import { isRegistrationPasswordLengthValid } from '../../modules/auth/registration-password.js';
import { normalizeRegistrationEmail } from '../../modules/auth/registration-email.js';
import { AdminProvisionError, parseAdminRoster } from './admin-roster.js';
import { BootstrapAdminEmailRepository } from './admin-email.repository.js';
import { BootstrapEmailCode } from './bootstrap-email-code.js';

export interface AdminEmailDelivery {
  send(to: string, code: string): Promise<unknown>;
}

export class AdminEmailVerifier {
  private readonly runner: TransactionRunner;
  private readonly accounts = new BootstrapAdminEmailRepository();
  constructor(
    pool: Pool,
    private readonly delivery: AdminEmailDelivery,
    private readonly passwords = new RegistrationPasswords(),
    private readonly codes = () => new BootstrapEmailCode(),
  ) {
    this.runner = new TransactionRunner(pool);
  }

  async verify(
    rosterInput: unknown,
    email: string,
    password: string,
    readCode: (remainingMilliseconds: number) => Promise<string>,
  ) {
    const roster = parseAdminRoster(rosterInput);
    email = normalizeRegistrationEmail(email);
    if (!roster.some((person) => person.correo === email))
      throw new AdminProvisionError('ADMIN_NOT_IN_ROSTER');
    const context = {
      tipo: 'MANTENIMIENTO' as const,
      requestId: randomUUID(),
      motivo:
        'Confirmación inicial de correo administrativo mediante código recibido.',
    };
    const observed = await this.runner.run(context, (tx) =>
      this.accounts.find(tx, email),
    );
    if (!observed) throw new AdminProvisionError('ADMIN_ACCOUNT_NOT_FOUND');
    if (
      !isRegistrationPasswordLengthValid(password) ||
      !(await this.passwords.verify(password, observed.passwordHash))
    )
      throw new AdminProvisionError('ADMIN_PASSWORD_REJECTED');
    if (observed.confirmed)
      return {
        status: 'already_confirmed' as const,
        id: observed.id,
        emailConfirmed: true as const,
      };
    const challenge = this.codes();
    try {
      try {
        await challenge.deliver((code) => this.delivery.send(email, code));
      } catch {
        throw new AdminProvisionError('ADMIN_EMAIL_DELIVERY_FAILED');
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        const remaining = challenge.remainingMilliseconds();
        if (remaining <= 0)
          throw new AdminProvisionError('ADMIN_EMAIL_CODE_EXPIRED');
        let code: string;
        try {
          code = await readCode(remaining);
        } catch (error) {
          if (challenge.remainingMilliseconds() <= 0)
            throw new AdminProvisionError('ADMIN_EMAIL_CODE_EXPIRED');
          throw error;
        }
        const result = challenge.accept(code);
        code = '';
        if (result === 'verified')
          return await this.runner.run(context, (tx) =>
            this.accounts.confirm(tx, observed, () => challenge.valid()),
          );
        if (result === 'expired')
          throw new AdminProvisionError('ADMIN_EMAIL_CODE_EXPIRED');
        if (result !== 'invalid')
          throw new AdminProvisionError('ADMIN_EMAIL_CODE_REJECTED');
      }
      throw new AdminProvisionError('ADMIN_EMAIL_CODE_REJECTED');
    } finally {
      challenge.close();
    }
  }
}
