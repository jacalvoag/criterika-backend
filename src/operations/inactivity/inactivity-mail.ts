import type { Mailer } from '@nestjs/mail';
import type { InactivityMail } from './inactivity-work.js';
/** Uses the same TLS-verified Brevo transport, with no automatic retry of a possibly accepted send. */
export class SmtpInactivityMail implements InactivityMail {
  constructor(
    private readonly mailer: Pick<Mailer, 'send'>,
    private readonly contactEmail: string,
  ) {}
  async send(to: string, id: string) {
    await this.mailer.send({
      to,
      subject: 'Criterika: aviso previo por inactividad',
      text: `Tu cuenta de Criterika lleva al menos 24 meses sin actividad personal. Se iniciará su eliminación transcurridos al menos 30 días desde este aviso. Para conservarla, vuelve a iniciar sesión antes de ese plazo. También puedes ejercer tus derechos de privacidad en ${this.contactEmail}.`,
      idempotencyKey: 'inactivity-' + id,
      retry: false,
      signal: AbortSignal.timeout(15000),
    });
  }
}
