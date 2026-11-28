import { CredentialAttemptLimiter } from './credential-attempt-limiter.js';

const t0 = new Date('2026-11-28T12:00:00Z');
const at = (s: number) => new Date(t0.getTime() + s * 1000);

describe('CredentialAttemptLimiter', () => {
  it('bloquea tras cinco fallos y informa el tiempo restante', () => {
    const l = new CredentialAttemptLimiter();
    for (let i = 0; i < 4; i++) l.fail('a', at(i));
    expect(l.retryAfterSeconds('a', at(4))).toBe(0);
    l.fail('a', at(4));
    expect(l.retryAfterSeconds('a', at(10))).toBe(290);
  });
  it('la ventana vence a los cinco minutos', () => {
    const l = new CredentialAttemptLimiter();
    for (let i = 0; i < 5; i++) l.fail('a', at(0));
    expect(l.retryAfterSeconds('a', at(299))).toBe(1);
    expect(l.retryAfterSeconds('a', at(300))).toBe(0);
  });
  it('un acierto limpia los fallos y las cuentas son independientes', () => {
    const l = new CredentialAttemptLimiter();
    for (let i = 0; i < 5; i++) l.fail('a', at(0));
    expect(l.retryAfterSeconds('b', at(1))).toBe(0);
    l.succeed('a');
    expect(l.retryAfterSeconds('a', at(1))).toBe(0);
  });
});
