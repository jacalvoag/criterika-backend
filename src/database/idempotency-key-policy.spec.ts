import { keyTimeRejected } from './idempotency-key-policy.js';
const at = new Date('2026-11-29T12:00:00Z');
function key(ms: number) {
  const time = ms.toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000000`;
}
describe('Horizonte verificable UUIDv7', () => {
  it('rechaza exactamente a las 24 horas y admite un milisegundo antes', () => {
    expect(keyTimeRejected(key(+at - 86400000), at)).toBe(true);
    expect(keyTimeRejected(key(+at - 86400000 + 1), at)).toBe(false);
  });
  it('tolera un minuto futuro, nunca más', () => {
    expect(keyTimeRejected(key(+at + 60000), at)).toBe(false);
    expect(keyTimeRejected(key(+at + 60001), at)).toBe(true);
  });
  it('el UUID antiguo necesita la política persistida, no se interpreta como fecha', () => {
    expect(
      keyTimeRejected('00000000-0000-4000-8000-000000000000', at),
    ).toBeNull();
  });
});
