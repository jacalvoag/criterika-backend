import { SecurityMailProtection } from './security-mail-protection.js';

const protection = () =>
  new SecurityMailProtection(Buffer.alloc(32, 1), Buffer.alloc(32, 2));
const ID = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const exp = new Date('2026-11-28T12:10:00Z');

describe('SecurityMailProtection', () => {
  it('rechaza claves de longitud incorrecta o repetidas', () => {
    expect(
      () => new SecurityMailProtection(Buffer.alloc(31), Buffer.alloc(32, 2)),
    ).toThrow();
    expect(
      () =>
        new SecurityMailProtection(Buffer.alloc(32, 1), Buffer.alloc(32, 1)),
    ).toThrow();
  });

  describe('código de recuperación', () => {
    const ACCOUNT = '2c8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
    it('siempre tiene seis dígitos, con ceros a la izquierda', () => {
      const p = protection();
      for (let i = 0; i < 2000; i++)
        expect(p.generateRecoveryCode()).toMatch(/^[0-9]{6}$/);
    });
    it('el verificador depende de desafío, cuenta y código', () => {
      const p = protection();
      const a = p.recoveryCodeVerifier(ID, ACCOUNT, '000042');
      expect(a).toHaveLength(32);
      expect(a.equals(p.recoveryCodeVerifier(ID, ACCOUNT, '000042'))).toBe(
        true,
      );
      expect(a.equals(p.recoveryCodeVerifier(ID, ACCOUNT, '000043'))).toBe(
        false,
      );
      expect(
        a.equals(
          p.recoveryCodeVerifier(
            '1b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f',
            ACCOUNT,
            '000042',
          ),
        ),
      ).toBe(false);
      expect(a.equals(p.recoveryCodeVerifier(ID, ID, '000042'))).toBe(false);
    });
    it('el dominio es distinto del de los códigos administrativos y depende de la clave', () => {
      const p = protection();
      expect(
        p
          .recoveryCodeVerifier(ID, ACCOUNT, '123456')
          .equals(p.adminCodeVerifier(ID, '123456')),
      ).toBe(false);
      const other = new SecurityMailProtection(
        Buffer.alloc(32, 9),
        Buffer.alloc(32, 2),
      );
      expect(
        other
          .recoveryCodeVerifier(ID, ACCOUNT, '123456')
          .equals(p.recoveryCodeVerifier(ID, ACCOUNT, '123456')),
      ).toBe(false);
    });
    it.each(['12345', '1234567', '12345a', ' 12345', '', '١٢٣٤٥٦'])(
      'rechaza el código %j',
      (code) => {
        expect(() =>
          protection().recoveryCodeVerifier(ID, ACCOUNT, code),
        ).toThrow();
      },
    );
    it('rechaza identificadores que no son UUID', () => {
      expect(() =>
        protection().recoveryCodeVerifier('x', ACCOUNT, '123456'),
      ).toThrow();
    });
  });

  describe('código administrativo', () => {
    it('es de seis dígitos y el verificador depende del desafío y del código', () => {
      const p = protection();
      expect(p.generateAdminCode()).toMatch(/^[0-9]{6}$/);
      const a = p.adminCodeVerifier(ID, '123456');
      expect(a.length).toBe(32);
      expect(a.equals(p.adminCodeVerifier(ID, '123456'))).toBe(true);
      expect(a.equals(p.adminCodeVerifier(ID, '123457'))).toBe(false);
      expect(
        a.equals(
          p.adminCodeVerifier('1b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f', '123456'),
        ),
      ).toBe(false);
    });
    it('no coincide con el verificador de recuperación aunque el texto sea igual', () => {
      const p = protection();
      expect(() => p.adminCodeVerifier(ID, '12345')).toThrow();
    });
  });

  describe('mensaje sellado', () => {
    it('recupera una recuperación y un código', () => {
      const p = protection();
      const recovery = {
        kind: 'RECOVERY_CODE' as const,
        challengeId: ID,
        destinationEmail: 'a@example.invalid',
        code: '000042',
        expiresAt: exp,
      };
      expect(p.recoverMail(ID, p.protectMail(recovery))).toEqual(recovery);
      const admin = {
        kind: 'ADMIN_CODE' as const,
        challengeId: ID,
        destinationEmail: 'a@example.invalid',
        code: '123456',
        expiresAt: exp,
      };
      expect(p.recoverMail(ID, p.protectMail(admin))).toEqual(admin);
    });
    it('no se abre con otro desafío, otra clave ni contenido alterado', () => {
      const p = protection();
      const sealed = p.protectMail({
        kind: 'ADMIN_CODE',
        challengeId: ID,
        destinationEmail: 'a@example.invalid',
        code: '123456',
        expiresAt: exp,
      });
      expect(() =>
        p.recoverMail('1b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f', sealed),
      ).toThrow();
      expect(() =>
        new SecurityMailProtection(
          Buffer.alloc(32, 1),
          Buffer.alloc(32, 3),
        ).recoverMail(ID, sealed),
      ).toThrow();
      const tampered = Buffer.from(sealed);
      tampered[tampered.length - 1] ^= 1;
      expect(() => p.recoverMail(ID, tampered)).toThrow();
    });
    it('el error no incluye el contenido', () => {
      try {
        protection().recoverMail(ID, Buffer.alloc(40));
      } catch (error) {
        expect(String(error)).not.toMatch(/token|code|123456/);
      }
    });
  });

  describe('canal externo de privacidad', () => {
    const EMAIL = 'persona@example.invalid';
    it('verificador del código ligado al desafío y al correo, separado de recuperación', () => {
      const p = protection();
      const v = p.privacyIntakeCodeVerifier(ID, EMAIL, '004217');
      expect(v).toHaveLength(32);
      expect(v.equals(p.privacyIntakeCodeVerifier(ID, EMAIL, '004218'))).toBe(
        false,
      );
      expect(
        v.equals(p.privacyIntakeCodeVerifier(ID, 'otra@example.invalid', '004217')),
      ).toBe(false);
      expect(v.equals(p.recoveryCodeVerifier(ID, ID, '004217'))).toBe(false);
      expect(() => p.privacyIntakeCodeVerifier(ID, EMAIL, '12345')).toThrow();
    });
    it('token de entrada opaco: se reconoce solo con la clave y nunca se guarda tal cual', () => {
      const p = protection();
      const token = p.privacyIntakeToken(ID);
      expect(token.length).toBeGreaterThanOrEqual(32);
      expect(p.readPrivacyIntakeToken(token)).toBe(ID);
      expect(p.privacyIntakeTokenVerifier(ID)).toHaveLength(32);
      expect(p.privacyIntakeTokenVerifier(ID).toString('latin1')).not.toContain(
        token,
      );
      const other = new SecurityMailProtection(
        Buffer.alloc(32, 3),
        Buffer.alloc(32, 2),
      );
      expect(other.readPrivacyIntakeToken(token)).toBeNull();
      expect(p.readPrivacyIntakeToken(token.slice(0, -1) + 'A')).toBeNull();
      expect(p.readPrivacyIntakeToken('Bearer x')).toBeNull();
      expect(p.readPrivacyIntakeToken(`pit1.${ID}`)).toBeNull();
    });
    it('sella y recupera el correo del código de entrada', () => {
      const p = protection();
      const sealed = p.protectMail({
        kind: 'PRIVACY_INTAKE_CODE',
        challengeId: ID,
        destinationEmail: EMAIL,
        code: '000042',
        expiresAt: exp,
      });
      expect(p.recoverMail(ID, sealed)).toEqual({
        kind: 'PRIVACY_INTAKE_CODE',
        challengeId: ID,
        destinationEmail: EMAIL,
        code: '000042',
        expiresAt: exp,
      });
    });
  });

  describe('token de rectificación de correo', () => {
    it('lleva su desafío, no se repite y solo su desafío lo verifica', () => {
      const p = protection();
      const a = p.generateEmailRectificationToken(ID);
      const b = p.generateEmailRectificationToken(ID);
      expect(a).not.toBe(b);
      expect(a).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
      expect(p.parseEmailRectificationToken(a)).toEqual({ challengeId: ID });
      expect(p.parseEmailRectificationToken(a.toUpperCase())).toBeNull();
      expect(p.parseEmailRectificationToken('x'.repeat(80))).toBeNull();
      const verifier = p.emailRectificationVerifier(ID, a);
      expect(verifier).toEqual(p.emailRectificationVerifier(ID, a));
      expect(verifier).not.toEqual(p.emailRectificationVerifier(ID, b));
      expect(verifier).not.toEqual(
        p.emailRectificationVerifier('1b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f', a),
      );
      expect(() => p.emailRectificationVerifier(ID, 'corto')).toThrow();
    });
    it('el correo sellado se recupera solo con su desafío y conserva el token', () => {
      const p = protection();
      const token = p.generateEmailRectificationToken(ID);
      const sealed = p.protectMail({
        kind: 'EMAIL_RECTIFICATION',
        challengeId: ID,
        destinationEmail: 'nuevo@example.invalid',
        token,
        expiresAt: exp,
      });
      expect(p.recoverMail(ID, sealed)).toEqual({
        kind: 'EMAIL_RECTIFICATION',
        challengeId: ID,
        destinationEmail: 'nuevo@example.invalid',
        token,
        expiresAt: exp,
      });
      expect(() =>
        p.recoverMail('1b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f', sealed),
      ).toThrow();
    });
  });
});
