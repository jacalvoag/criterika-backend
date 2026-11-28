import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  ADMIN_SESSION_TTL_MS,
  AdminSessionsService,
} from './admin-sessions.service.js';

const at = new Date('2026-11-28T12:00:00Z');
const tx = {} as PoolClient;
const ACCOUNT = '11111111-1111-4111-8111-111111111111';

function build() {
  const create = vi.fn(async () => undefined);
  const signAdminAccess = vi.fn(
    (i: { expiresInSeconds: number }) => 'A'.repeat(40) + i.expiresInSeconds,
  );
  return {
    service: new AdminSessionsService({ create }, { signAdminAccess }),
    create,
    signAdminAccess,
  };
}

describe('AdminSessionsService', () => {
  it('crea una sesión absoluta de ocho horas con acceso de quince minutos', async () => {
    const { service, create, signAdminAccess } = build();
    const s = await service.issueForAdmin(tx, ACCOUNT, at);
    expect(s.sessionExpiresAt.getTime() - at.getTime()).toBe(
      ADMIN_SESSION_TTL_MS,
    );
    expect(ADMIN_SESSION_TTL_MS).toBe(8 * 3600 * 1000);
    expect(s.accessExpiresIn).toBe(900);
    expect(signAdminAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT,
        sessionId: s.sessionId,
        expiresInSeconds: 900,
      }),
    );
    expect(create).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        sessionId: s.sessionId,
        accountId: ACCOUNT,
        expiresAt: s.sessionExpiresAt,
      }),
    );
  });
  it('guarda solo el hash del refresh y devuelve el secreto una vez', async () => {
    const { service, create } = build();
    const s = await service.issueForAdmin(tx, ACCOUNT, at);
    expect(s.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = (
      create.mock.calls[0] as unknown as [unknown, { refreshHash: Buffer }]
    )[1];
    expect(
      Buffer.from(stored.refreshHash).equals(
        createHash('sha256').update(s.refreshToken).digest(),
      ),
    ).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(s.refreshToken);
  });
  it('dos sesiones nunca comparten identificador ni secreto', async () => {
    const { service } = build();
    const a = await service.issueForAdmin(tx, ACCOUNT, at);
    const b = await service.issueForAdmin(tx, ACCOUNT, at);
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.refreshToken).not.toBe(b.refreshToken);
  });
  it('el acceso nunca supera lo que resta de la sesión', () => {
    const { service, signAdminAccess } = build();
    const expires = new Date(at.getTime() + 120_000);
    expect(service.issueAccess(ACCOUNT, 's', at, expires).accessExpiresIn).toBe(
      120,
    );
    expect(signAdminAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({ expiresInSeconds: 120 }),
    );
    expect(() => service.issueAccess(ACCOUNT, 's', at, at)).toThrow(RangeError);
  });
});
