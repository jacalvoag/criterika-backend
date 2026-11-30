import { parsePlayerLoginInput } from './player-login.js';
import { parsePlayerPasswordChangeInput } from './player-password-change.js';
import { parsePasswordResetInput } from './password-recovery.js';
import { parseRegistrationInput } from './registration-input.js';

const registration = (contrasena: string) =>
  parseRegistrationInput(
    {
      nombre: 'Ana',
      apellidos: 'Pérez',
      fechaNacimiento: '2000-01-01',
      correo: 'ana@example.invalid',
      contrasena,
      aceptacion: {
        terminosVersionId: 'ABCDEF12-3456-4000-8000-123456789ABC',
        avisoVersionId: 'abcdef12-3456-4000-8000-123456789abd',
        aceptaTerminos: true,
        reconoceAvisoPresentado: true,
        consienteFinalidadesIds: ['cuenta'],
      },
    },
    { serverDate: '2026-11-29', leapDayAnniversary: 'FEBRUARY_28' },
  ).ok;
const recovery = (nuevaContrasena: string) =>
  parsePasswordResetInput({
    correo: 'a@example.invalid',
    codigo: '123456',
    nuevaContrasena,
  }).ok;
const change = (nuevaContrasena: string) =>
  parsePlayerPasswordChangeInput({
    contrasenaActual: 'Historica-clave-1',
    nuevaContrasena,
  }).ok;

const samples: [string, boolean][] = [
  ['Abcdefghij1!', true],
  ['Abcdefghij1', false],
  ['Abcdefghi1!', false],
  ['abcdefghij1!', false],
  ['Abcdefghijk!', false],
  ['Abcdefghij12', false],
  ['Abcdefghij1 ', false],
  ['Abcdefghij 1!', true],
  ['Ñandúcontra٣!!', true],
  ['A1' + '🔐'.repeat(10), true],
  ['A1' + '🔐'.repeat(9), false],
  ['A1!' + 'a'.repeat(125), true],
  ['A1!' + 'a'.repeat(126), false],
  ['Abcdefghij1!\0', false],
];

describe('la misma política en registro, recuperación y cambio', () => {
  it.each(samples)(
    '%j se acepta=%s en los tres flujos',
    (password, accepted) => {
      expect(registration(password)).toBe(accepted);
      expect(recovery(password)).toBe(accepted);
      expect(change(password)).toBe(accepted);
    },
  );

  it('el cambio no exige la política a la contraseña actual histórica', () => {
    expect(
      parsePlayerPasswordChangeInput({
        contrasenaActual: 'todo en minusculas',
        nuevaContrasena: 'Abcdefghij1!',
      }).ok,
    ).toBe(true);
  });

  it('el login conserva una contraseña histórica que incumple la política', () => {
    expect(
      parsePlayerLoginInput({
        correo: 'ana@example.invalid',
        contrasena: 'todo en minusculas',
      }).ok,
    ).toBe(true);
  });
});
