import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { IdempotencyStore } from '../../src/database/idempotency-store.js';
import { PlayerProfileService } from '../../src/modules/accounts/player-profile.service.js';
import { PostgresSessionManagementRepository } from '../../src/modules/security/repositories/session-management.repository.js';
import {
  authHarness,
  OTHER_PLAYER_ID,
  PLAYER_ID,
} from './helpers/auth-harness.js';

const h = authHarness();
const ADMIN = '00000000-0000-4000-8000-000000000001';
let clockNow: (() => Date) | undefined;
const service = new PlayerProfileService({
  runner: h.runner,
  profiles: h.profiles,
  states: h.states,
  management: new PostgresSessionManagementRepository(),
  idempotency: new IdempotencyStore(Buffer.alloc(32, 7), Buffer.alloc(32, 8)),
  clock: () => (clockNow ? clockNow() : new Date()),
});
const get = async (actor: { accessToken: string }) =>
  service.get(await h.authenticate(actor.accessToken));
const administrative = <T>(work: (tx: PoolClient) => Promise<T>) =>
  h.runner.run(
    { tipo: 'ADMINISTRADOR', actorId: ADMIN, requestId: randomUUID() },
    work,
  );
const sanction = (
  tipo: 'TEMPORAL' | 'BLOQUEO',
  inicio: Date,
  vence: Date | null,
  levantada: Date | null = null,
) =>
  administrative((tx) =>
    tx.query(
      `INSERT INTO criterika.sanciones(id,jugador_id,tipo,motivo,administrador_id,inicio,vence_en,levantada_en)
       VALUES($1,$2,$3,'Motivo privado ficticio',$4,$5,$6,$7)`,
      [randomUUID(), PLAYER_ID, tipo, ADMIN, inicio, vence, levantada],
    ),
  );
async function restriction() {
  const request = randomUUID();
  const resolution = randomUUID();
  await administrative(async (tx) => {
    await tx.query(
      `INSERT INTO criterika.solicitudes_privacidad(id,folio,titular_cuenta_id,nombre_solicitante,correo_notificaciones,tipo,alcance,descripcion,limite_respuesta_en)
       VALUES($1::uuid,($1::uuid)::text,$2,'Solicitante ficticio','ficticio@example.invalid','OPOSICION','DATOS_ESPECIFICOS','Expediente privado ficticio',now()+interval '30 days')`,
      [request, PLAYER_ID],
    );
    await tx.query(
      `INSERT INTO criterika.resoluciones_privacidad(id,solicitud_id,resultado,motivo_privado,fundamento)
       VALUES($1,$2,'PROCEDENTE','Resolución privada ficticia','Fundamento ficticio')`,
      [resolution, request],
    );
    await tx.query(
      'INSERT INTO criterika.resolucion_finalidades(resolucion_id,finalidad_codigo) VALUES($1,$2)',
      [resolution, 'cuenta'],
    );
    await tx.query(
      `INSERT INTO criterika.restricciones_tratamiento(jugador_id,finalidad_codigo,resolucion_id,aplicada_en)
       VALUES($1,'cuenta',$2,now()-interval '1 hour')`,
      [PLAYER_ID, resolution],
    );
  });
}
const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

beforeAll(() => h.prepare());
beforeEach(async () => {
  clockNow = undefined;
  await h.reset();
});
afterAll(() => h.close());

describe('consulta del perfil propio con PostgreSQL', () => {
  it('devuelve exactamente el perfil de la sesión, con la versión persistida', async () => {
    const session = await h.login();
    const result = await get(session);
    expect(result.kind).toBe('profile');
    if (result.kind !== 'profile') return;
    expect(result.profile).toEqual({
      id: PLAYER_ID,
      nombre: 'Ana',
      apellidos: 'Prueba',
      fechaNacimiento: '2000-01-01',
      correo: 'jugador@example.invalid',
      avatarMediaId: null,
      estado: 'ACTIVA',
      suspensionHasta: null,
      creadaEn: expect.stringMatching(/Z$/),
      version: expect.any(Number),
    });
    const stored = await h.operator.query(
      'SELECT version::text FROM criterika.cuentas WHERE id=$1',
      [PLAYER_ID],
    );
    expect(String(result.profile.version)).toBe(stored.rows[0].version);
  });

  it('no revela datos de otra cuenta ni columnas internas', async () => {
    const other = await get(await h.login('otra@example.invalid'));
    expect(other).toMatchObject({
      kind: 'profile',
      profile: { id: OTHER_PLAYER_ID, correo: 'otra@example.invalid' },
    });
    expect(JSON.stringify(other)).not.toMatch(
      /hash|argon|contrasena|motivo|refresh|token/i,
    );
  });

  describe('estado efectivo con las reglas existentes', () => {
    it('sanción temporal vigente: SUSPENDIDA con su fin; vencida o levantada: ACTIVA', async () => {
      const session = await h.login();
      const ends = hours(48);
      await sanction('TEMPORAL', hours(-2), ends);
      const suspended = await get(session);
      expect(suspended).toMatchObject({
        profile: {
          estado: 'SUSPENDIDA',
          suspensionHasta: ends.toISOString(),
        },
      });
      clockNow = () => hours(72);
      expect(await get(session)).toMatchObject({
        profile: { estado: 'ACTIVA', suspensionHasta: null },
      });
      clockNow = undefined;
      await administrative((tx) =>
        tx.query(
          'UPDATE criterika.sanciones SET levantada_en=now() WHERE jugador_id=$1',
          [PLAYER_ID],
        ),
      );
      expect(await get(session)).toMatchObject({
        profile: { estado: 'ACTIVA' },
      });
    });

    it('bloqueo: BLOQUEADA, y no impide consultar el perfil', async () => {
      const session = await h.login();
      await sanction('BLOQUEO', hours(-1), null);
      expect(await get(session)).toMatchObject({
        kind: 'profile',
        profile: { estado: 'BLOQUEADA', suspensionHasta: null },
      });
    });

    it('restricción de privacidad: RESTRINGIDA, sin inventar EDAD_NO_ADMITIDA', async () => {
      const session = await h.login();
      await restriction();
      const result = await get(session);
      expect(result).toMatchObject({
        profile: { estado: 'RESTRINGIDA', suspensionHasta: null },
      });
      expect(JSON.stringify(result)).not.toContain('EDAD_NO_ADMITIDA');
    });

    it('la prioridad existente decide entre bloqueo y sanción temporal', async () => {
      const session = await h.login();
      await sanction('TEMPORAL', hours(-1), hours(10));
      await sanction('BLOQUEO', hours(-1), null);
      expect(await get(session)).toMatchObject({
        profile: { estado: 'BLOQUEADA' },
      });
    });
  });

  describe('disponibilidad entre la guarda y la lectura', () => {
    it.each([
      [
        'sesión revocada',
        (id: string) =>
          h.asOperator([
            [
              'UPDATE criterika.sesiones SET revocada_en=now() WHERE id=$1',
              [id],
            ],
          ]),
      ],
      [
        'sesión vencida',
        (id: string) =>
          h.asOperator([
            [
              "UPDATE criterika.sesiones SET creada_en=now()-interval '3 hours',expira_en=now()-interval '1 second' WHERE id=$1",
              [id],
            ],
          ]),
      ],
      [
        'cuenta en cancelación',
        () =>
          h.asOperator([
            [
              "UPDATE criterika.cuentas SET situacion_operativa='CANCELACION_EN_PROCESO' WHERE id=$1",
              [PLAYER_ID],
            ],
          ]),
      ],
    ])(
      '%s: AUTHENTICATION_REQUIRED con un principal verificado antes',
      async (_name, change) => {
        const session = await h.login();
        const player = await h.authenticate(session.accessToken);
        await change(session.sessionId);
        expect(await service.get(player)).toEqual({
          kind: 'rejected',
          code: 'AUTHENTICATION_REQUIRED',
        });
      },
    );
  });
});
