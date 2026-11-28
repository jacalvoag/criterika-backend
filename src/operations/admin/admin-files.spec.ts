import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAdminRoster } from './admin-files.js';
import { provisionErrorCode } from './provision-admin-cli.js';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'criterika-admin-files-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('identifica un archivo ausente sin exponer su ruta', () => {
  const path = join(directory, 'privado-no-existe.json');
  try {
    readAdminRoster(path);
    throw new Error('Debió rechazar el archivo');
  } catch (error) {
    expect(provisionErrorCode(error)).toBe('ADMIN_ROSTER_UNREADABLE');
  }
});

it('distingue JSON inválido de un manifiesto con estructura inválida', () => {
  const path = join(directory, 'roster.json');
  writeFileSync(path, '{ "secreto ficticio":');
  expect(() => readAdminRoster(path)).toThrow('ADMIN_ROSTER_JSON_INVALID');
  writeFileSync(path, '{}');
  expect(() => readAdminRoster(path)).toThrow('ADMIN_ROSTER_INVALID');
});

it('acepta JSON UTF-8 con BOM de editores Windows sin cambiar correos', () => {
  const roster = {
    administradores: ['uno', 'dos', 'tres'].map((n) => ({
      correo: n + '@example.invalid',
      nombre: n,
      apellidos: 'Prueba',
    })),
  };
  const path = join(directory, 'roster.json');
  writeFileSync(path, '\uFEFF' + JSON.stringify(roster));
  expect(readAdminRoster(path)).toEqual(roster.administradores);
});
