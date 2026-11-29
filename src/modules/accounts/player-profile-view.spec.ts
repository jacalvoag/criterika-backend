import {
  exactVersion,
  profileEtag,
  projectUserProfile,
} from './player-profile-view.js';
import type { PlayerAccountStateSnapshot } from './repositories/player-account-state.repository.js';
import type { PlayerProfileSnapshot } from './repositories/player-profile.repository.js';

const ID = '0b8e3c1a-5d2f-4f6a-9c3e-7a1b2c3d4e5f';
const profile = (
  over: Partial<PlayerProfileSnapshot> = {},
): PlayerProfileSnapshot => ({
  id: ID,
  nombre: 'María José',
  apellidos: "O'Brien Núñez",
  fechaNacimiento: '2001-02-03',
  correo: 'maria@example.test',
  avatarMediaId: null,
  situacionOperativa: 'HABILITADA',
  creadaEn: new Date('2026-01-02T03:04:05.678Z'),
  version: 7n,
  ...over,
});
const state = (
  over: Partial<PlayerAccountStateSnapshot> = {},
): PlayerAccountStateSnapshot => ({
  cuentaId: ID,
  evaluadaEn: new Date('2026-11-28T12:00:00Z'),
  sanciones: [],
  finalidadesRestringidas: [],
  ...over,
});

describe('projectUserProfile', () => {
  it('expone exactamente los campos del contrato', () => {
    const view = projectUserProfile(profile(), state());
    expect(Object.keys(view).sort()).toEqual(
      [
        'apellidos',
        'avatarMediaId',
        'correo',
        'creadaEn',
        'estado',
        'fechaNacimiento',
        'id',
        'nombre',
        'suspensionHasta',
        'version',
      ].sort(),
    );
    expect(view).toMatchObject({
      estado: 'ACTIVA',
      suspensionHasta: null,
      creadaEn: '2026-01-02T03:04:05.678Z',
      version: 7,
    });
  });
  it('no filtra columnas adicionales del snapshot', () => {
    const view = projectUserProfile(
      { ...profile(), contrasena: 'x', hash: 'y' } as never,
      state({
        sanciones: [{ tipo: 'BLOQUEO', inicio: new Date(), venceEn: null }],
        motivo: 'interno',
      } as never),
    );
    expect(JSON.stringify(view)).not.toMatch(/contrasena|hash|interno|motivo/);
  });
  it('sanción temporal vigente: SUSPENDIDA con su fin', () => {
    const ends = new Date('2026-12-01T00:00:00Z');
    const view = projectUserProfile(
      profile(),
      state({
        sanciones: [
          {
            tipo: 'TEMPORAL',
            inicio: new Date('2026-11-01T00:00:00Z'),
            venceEn: ends,
          },
        ],
      }),
    );
    expect(view.estado).toBe('SUSPENDIDA');
    expect(view.suspensionHasta).toBe(ends.toISOString());
  });
  it('sin sanciones vigentes (vencida) la cuenta sigue ACTIVA', () => {
    expect(projectUserProfile(profile(), state()).estado).toBe('ACTIVA');
  });
  it('bloqueo, restricción de privacidad y cancelación respetan la prioridad existente', () => {
    const block = {
      tipo: 'BLOQUEO' as const,
      inicio: new Date(),
      venceEn: null,
    };
    expect(
      projectUserProfile(profile(), state({ sanciones: [block] })).estado,
    ).toBe('BLOQUEADA');
    const restricted = projectUserProfile(
      profile(),
      state({ finalidadesRestringidas: ['ANALITICA'] }),
    );
    expect(restricted.estado).toBe('RESTRINGIDA');
    expect(restricted.suspensionHasta).toBeNull();
    expect(
      projectUserProfile(
        profile({ situacionOperativa: 'CANCELACION_EN_PROCESO' }),
        state({ sanciones: [block] }),
      ).estado,
    ).toBe('CANCELACION_EN_PROCESO');
  });
});

describe('versión y ETag', () => {
  it('el ETag representa la misma versión que el cuerpo', () => {
    const view = projectUserProfile(profile({ version: 12n }), state());
    expect(profileEtag(view.version)).toBe('"v12"');
  });
  it('no convierte un bigint impreciso en número', () => {
    expect(exactVersion(BigInt(Number.MAX_SAFE_INTEGER))).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(() => exactVersion(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(
      RangeError,
    );
    expect(() => exactVersion(0n)).toThrow(RangeError);
    expect(() => profileEtag(0)).toThrow(RangeError);
    expect(() => profileEtag(1.5)).toThrow(RangeError);
  });
});
