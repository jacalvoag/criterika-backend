import {
  isRegistrationMailbox,
  normalizeRegistrationEmail,
} from '../../modules/auth/registration-email.js';

export class AdminProvisionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'AdminProvisionError';
  }
}

export interface AdminIdentity {
  correo: string;
  nombre: string;
  apellidos: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const name = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  Array.from(value).length <= 120 &&
  Array.from(value).every((character) => {
    const code = character.codePointAt(0)!;
    return code >= 32 && code !== 127;
  });

/** The operator supplies the three identities; no roster is hardcoded in runtime code. */
export function parseAdminRoster(value: unknown): AdminIdentity[] {
  if (
    !record(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.administradores) ||
    value.administradores.length !== 3
  )
    throw new AdminProvisionError('ADMIN_ROSTER_INVALID');
  const roster = value.administradores.map((item: unknown) => {
    if (
      !record(item) ||
      Object.keys(item).sort().join(',') !== 'apellidos,correo,nombre' ||
      typeof item.correo !== 'string' ||
      !isRegistrationMailbox(item.correo.trim()) ||
      !name(item.nombre) ||
      !name(item.apellidos)
    )
      throw new AdminProvisionError('ADMIN_ROSTER_INVALID');
    return {
      correo: normalizeRegistrationEmail(item.correo),
      nombre: item.nombre.trim(),
      apellidos: item.apellidos.trim(),
    };
  });
  if (new Set(roster.map((item) => item.correo)).size !== 3)
    throw new AdminProvisionError('ADMIN_ROSTER_INVALID');
  return roster;
}
