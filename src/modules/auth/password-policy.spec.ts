import {
  evaluatePasswordPolicy,
  isPasswordPolicyValid,
} from './password-policy.js';

const base = 'Abcdefghij1!';

describe('política de contraseña nueva', () => {
  it('acepta una contraseña que cumple los cuatro requisitos', () => {
    expect(base).toHaveLength(12);
    expect(isPasswordPolicyValid(base)).toBe(true);
  });

  it('límites 11, 12, 128 y 129 puntos de código', () => {
    const pad = (n: number) => base.slice(0, 4) + 'a'.repeat(n - 7) + '1!Z';
    expect(isPasswordPolicyValid(pad(11))).toBe(false);
    expect(isPasswordPolicyValid(pad(12))).toBe(true);
    expect(isPasswordPolicyValid(pad(128))).toBe(true);
    expect(isPasswordPolicyValid(pad(129))).toBe(false);
  });

  it('cada requisito ausente se rechaza por separado', () => {
    expect(evaluatePasswordPolicy('abcdefghij1!')).toMatchObject({
      length: true,
      uppercase: false,
    });
    expect(evaluatePasswordPolicy('Abcdefghijk!')).toMatchObject({
      number: false,
    });
    expect(evaluatePasswordPolicy('Abcdefghij12')).toMatchObject({
      special: false,
    });
    for (const weak of ['abcdefghij1!', 'Abcdefghijk!', 'Abcdefghij12'])
      expect(isPasswordPolicyValid(weak)).toBe(false);
  });

  it('el espacio no cuenta como carácter especial, pero se conserva', () => {
    expect(isPasswordPolicyValid('Abcdefghij1 ')).toBe(false);
    expect(isPasswordPolicyValid('Abcdefghij 1!')).toBe(true);
  });

  it('mayúsculas y números Unicode cuentan', () => {
    expect(isPasswordPolicyValid('Ñandúcontra٣!!')).toBe(true);
    expect(isPasswordPolicyValid('Абвгдеёжзий7!')).toBe(true);
  });

  it('un carácter fuera del plano básico cuenta como uno y como especial', () => {
    expect(isPasswordPolicyValid('Abcdefghij1🔐')).toBe(true);
    expect(isPasswordPolicyValid('A1' + '🔐'.repeat(10))).toBe(true);
    expect(isPasswordPolicyValid('A1' + '🔐'.repeat(9))).toBe(false);
    expect(isPasswordPolicyValid('A1' + '🔐'.repeat(126))).toBe(true);
    expect(isPasswordPolicyValid('A1' + '🔐'.repeat(127))).toBe(false);
  });

  it('rechaza NUL y entradas que no son texto', () => {
    expect(isPasswordPolicyValid('Abcdefghij1!\0')).toBe(false);
    expect(isPasswordPolicyValid(undefined)).toBe(false);
    expect(isPasswordPolicyValid(12345678901234)).toBe(false);
  });
});
