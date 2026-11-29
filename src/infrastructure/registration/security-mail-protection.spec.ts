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

  describe('token de recuperación', () => {
    it('el token emitido se interpreta con el mismo desafío y verificador', () => {
      const p = protection();
      const { token, verifier } = p.issueRecovery(ID);
      expect(token).toMatch(/^[A-Za-z0-9_-]{65}$/);
      const parsed = p.parseRecoveryToken(token);
      expect(parsed?.challengeId).toBe(ID);
      expect(parsed?.verifier.equals(verifier)).toBe(true);
    });
    it('dos emisiones del mismo desafío tienen secretos distintos', () => {
      const p = protection();
      expect(p.issueRecovery(ID).token).not.toBe(p.issueRecovery(ID).token);
    });
    it('un secreto distinto con codificación válida produce otro verificador', () => {
      const p = protection();
      const { token, verifier } = p.issueRecovery(ID);
      const handle = token.slice(0, 22);
      const secret = Buffer.from(token.slice(22), 'base64url');
      expect(secret).toHaveLength(32);
      secret[0] ^= 1;
      const altered = p.parseRecoveryToken(
        handle + secret.toString('base64url'),
      );
      expect(altered).not.toBeNull();
      expect(altered?.challengeId).toBe(ID);
      expect(altered?.verifier.equals(verifier)).toBe(false);
    });
    it('rechaza una codificación no canónica del secreto', () => {
      const p = protection();
      const handle = Buffer.from(ID.replaceAll('-', ''), 'hex').toString(
        'base64url',
      );
      const canonical = handle + Buffer.alloc(32, 0).toString('base64url');
      expect(canonical.endsWith('A')).toBe(true);
      expect(p.parseRecoveryToken(canonical)?.challengeId).toBe(ID);
      // Same 32 bytes plus non-zero padding bits: not the canonical encoding.
      expect(p.parseRecoveryToken(canonical.slice(0, -1) + 'B')).toBeNull();
    });
    it('otra clave de verificación no reproduce el verificador', () => {
      const { token, verifier } = protection().issueRecovery(ID);
      const other = new SecurityMailProtection(
        Buffer.alloc(32, 9),
        Buffer.alloc(32, 2),
      );
      expect(other.parseRecoveryToken(token)?.verifier.equals(verifier)).toBe(
        false,
      );
    });
    it.each([
      undefined,
      null,
      42,
      '',
      'corto',
      'x'.repeat(64),
      'x'.repeat(66),
      '!'.repeat(65),
    ])('token malformado %j se descarta', (value) => {
      expect(protection().parseRecoveryToken(value)).toBeNull();
    });
    it('el identificador debe ser un UUID', () => {
      expect(() => protection().issueRecovery('no-uuid')).toThrow();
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
      const { token } = p.issueRecovery(ID);
      const recovery = {
        kind: 'RECOVERY' as const,
        challengeId: ID,
        destinationEmail: 'a@example.invalid',
        token,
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
});
