import { purgeSettings } from './purge-settings.js';

const base = {
  DB_HOST: 'db.interno',
  DB_NAME: 'criterika',
  DB_USER: 'api',
  DB_PASSWORD: 'clave-api',
  MAINTENANCE_DB_USER: 'mantenimiento',
  MAINTENANCE_DB_PASSWORD: 'clave-mant',
};

describe('purgeSettings', () => {
  it('usa el login de mantenimiento y los valores predeterminados acordados', () => {
    const settings = purgeSettings(base);
    expect(settings.database).toMatchObject({
      user: 'mantenimiento',
      password: 'clave-mant',
      host: 'db.interno',
      poolMax: 2,
    });
    expect(settings).toMatchObject({
      limit: 100,
      intervalMs: 60_000,
      policy: {
        registrationGraceMs: 600_000,
        challengeGraceMs: 3_600_000,
        sessionRetentionMs: 30 * 86_400_000,
        idempotencyMarkRetentionMs: 30 * 86_400_000,
      },
    });
  });

  it('exige el login propio y nombra la variable de mantenimiento', () => {
    const { MAINTENANCE_DB_USER, MAINTENANCE_DB_PASSWORD, ...rest } = base;
    void MAINTENANCE_DB_USER;
    void MAINTENANCE_DB_PASSWORD;
    expect(() => purgeSettings(rest)).toThrow(
      'Configuración inválida: MAINTENANCE_DB_PASSWORD, MAINTENANCE_DB_USER.',
    );
  });

  it('rechaza reutilizar el usuario de la API', () => {
    expect(() =>
      purgeSettings({ ...base, MAINTENANCE_DB_USER: 'api' }),
    ).toThrow('Configuración inválida: MAINTENANCE_DB_USER.');
  });

  it('rechaza valores fuera de rango sin mostrarlos', () => {
    try {
      purgeSettings({
        ...base,
        PURGE_BATCH: '9999',
        PURGE_CHALLENGE_GRACE_MS: 'PRIVADO',
        PURGE_SESSION_RETENTION_MS: '1000',
      });
      expect.unreachable();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toBe(
        'Configuración inválida: PURGE_BATCH, PURGE_CHALLENGE_GRACE_MS, PURGE_SESSION_RETENTION_MS.',
      );
      expect(message).not.toContain('PRIVADO');
      expect(message).not.toContain('clave');
    }
  });

  it('no admite retener una marca menos que la vida máxima de sesión ni más que el tope', () => {
    const day = 86_400_000;
    for (const value of ['3600000', String(30 * day - 1), String(31 * day)])
      expect(() =>
        purgeSettings({ ...base, PURGE_IDEMPOTENCY_MARK_RETENTION_MS: value }),
      ).toThrow('Configuración inválida: PURGE_IDEMPOTENCY_MARK_RETENTION_MS.');
    expect(
      purgeSettings({
        ...base,
        PURGE_IDEMPOTENCY_MARK_RETENTION_MS: String(30 * day),
      }).policy.idempotencyMarkRetentionMs,
    ).toBe(30 * day);
  });
});

it('no permite un intervalo que vuelva obsoleto el registro externo', () => {
  expect(() => purgeSettings({ ...base, PURGE_INTERVAL_MS: '300000' })).toThrow(
    'Configuración inválida: PURGE_INTERVAL_MS.',
  );
});
