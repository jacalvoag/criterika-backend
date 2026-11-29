/** SMTP configuration is independent of database and signing secrets. */
export function mailSettings(env: Record<string, unknown>) {
  const required = (name: string) => {
    const value = env[name];
    if (typeof value !== 'string' || !value.trim())
      throw new Error(`Configuración inválida: ${name}.`);
    return value;
  };
  const smtp = required('SMTP_URL');
  let u: URL;
  try {
    u = new URL(smtp);
  } catch {
    throw new Error('Configuración inválida: SMTP_URL.');
  }
  if (
    !['smtp:', 'smtps:'].includes(u.protocol) ||
    u.search ||
    u.hash ||
    u.hostname === '' ||
    u.pathname !== ''
  )
    throw new Error('Configuración inválida: SMTP_URL.');
  const from = required('MAIL_FROM');
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(from))
    throw new Error('Configuración inválida: MAIL_FROM.');
  return { smtpUrl: smtp, mailFrom: from };
}
