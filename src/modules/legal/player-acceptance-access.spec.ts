import type { PoolClient } from 'pg';
import {
  decideAcceptanceAccess,
  isAcceptancePending,
  type CurrentLegalFlags,
} from './player-acceptance-access.js';
import { PlayerAcceptanceAccessService } from './player-acceptance-access.service.js';

const T1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const T2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const P1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const P2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const playerId = '11111111-1111-4111-8111-111111111111';
const current = (
  terms: string,
  privacy: string,
  requires = { terms: true, privacy: true },
): CurrentLegalFlags => ({
  terms: { id: terms, requiresAcceptance: requires.terms },
  privacy: { id: privacy, requiresAcceptance: requires.privacy },
});
const accepted = (terminosVersionId: string, avisoVersionId: string) => ({
  terminosVersionId,
  avisoVersionId,
});

describe('isAcceptancePending', () => {
  it('no hay pendiente si la última aceptación coincide con las versiones vigentes', () => {
    expect(isAcceptancePending(current(T1, P1), accepted(T1, P1))).toBe(false);
    expect(
      isAcceptancePending(current(T1, P1), accepted(T1.toUpperCase(), P1)),
    ).toBe(false);
  });

  it('hay pendiente si cambió un documento que requiere aceptación', () => {
    expect(isAcceptancePending(current(T2, P1), accepted(T1, P1))).toBe(true);
    expect(isAcceptancePending(current(T1, P2), accepted(T1, P1))).toBe(true);
  });

  it('una versión editorial sin aceptación requerida no crea pendiente', () => {
    expect(
      isAcceptancePending(
        current(T2, P2, { terms: false, privacy: false }),
        accepted(T1, P1),
      ),
    ).toBe(false);
  });

  it('sin aceptación registrada siempre hay pendiente', () => {
    expect(isAcceptancePending(current(T1, P1), null)).toBe(true);
  });
});

describe('decideAcceptanceAccess', () => {
  it('la aceptación pendiente bloquea intentos nuevos y compras', () => {
    expect(decideAcceptanceAccess(true, 'NEW_ATTEMPT')).toEqual({
      ok: false,
      reason: 'ACCEPTANCE_REQUIRED',
    });
    expect(decideAcceptanceAccess(true, 'PURCHASE')).toEqual({
      ok: false,
      reason: 'ACCEPTANCE_REQUIRED',
    });
  });

  it('la aceptación pendiente no afecta intentos ya iniciados', () => {
    expect(decideAcceptanceAccess(true, 'ONGOING_ATTEMPT')).toEqual({
      ok: true,
    });
  });

  it('sin pendiente permite todas las operaciones', () => {
    for (const op of ['NEW_ATTEMPT', 'ONGOING_ATTEMPT', 'PURCHASE'] as const)
      expect(decideAcceptanceAccess(false, op)).toEqual({ ok: true });
  });
});

describe('PlayerAcceptanceAccessService', () => {
  const tx = {} as PoolClient;
  function setup(
    selection: { termsVersionId: string; privacyVersionId: string } | null,
    latest: ReturnType<typeof accepted> | null,
    requiresAcceptance = true,
  ) {
    const document = (id: string) =>
      id === selection?.termsVersionId
        ? { id, type: 'TERMINOS' as const, requiresAcceptance }
        : id === selection?.privacyVersionId
          ? { id, type: 'AVISO_PRIVACIDAD' as const, requiresAcceptance }
          : null;
    const documents = {
      requiresAcceptanceAfter: vi.fn().mockResolvedValue(false),
      getCurrentSnapshot: vi.fn().mockResolvedValue(selection),
      getCurrentForShare: vi.fn().mockResolvedValue(selection),
      getPublishedDocument: vi.fn((_tx: PoolClient, id: string) =>
        Promise.resolve(document(id)),
      ),
    };
    const acceptances = {
      listOwned: vi.fn().mockResolvedValue({ items: latest ? [latest] : [] }),
    };
    return {
      documents,
      acceptances,
      service: new PlayerAcceptanceAccessService(documents, acceptances),
    };
  }
  const v2 = { termsVersionId: T2, privacyVersionId: P1 };

  it('una revisión editorial no borra el cambio contractual intermedio pendiente', async () => {
    const { service, documents } = setup(v2, accepted(T1, P1), false);
    documents.requiresAcceptanceAfter.mockResolvedValue(true);
    expect(await service.authorize(tx, playerId, 'NEW_ATTEMPT')).toEqual({
      ok: false,
      reason: 'ACCEPTANCE_REQUIRED',
    });
    expect(documents.requiresAcceptanceAfter).toHaveBeenCalledWith(
      tx,
      'TERMINOS',
      T1,
      T2,
    );
  });

  it('los cambios exclusivamente editoriales permiten operar sin nueva aceptación', async () => {
    const { service, documents } = setup(v2, accepted(T1, P1), false);
    expect(await service.authorize(tx, playerId, 'PURCHASE')).toEqual({
      ok: true,
    });
    expect(documents.requiresAcceptanceAfter).toHaveBeenCalledOnce();
  });

  it('comprueba también el historial del aviso de privacidad', async () => {
    const { service, documents } = setup(
      { termsVersionId: T1, privacyVersionId: P2 },
      accepted(T1, P1),
      false,
    );
    documents.requiresAcceptanceAfter.mockResolvedValue(true);
    expect(await service.pending(tx, playerId)).toEqual({
      ok: true,
      pending: true,
    });
    expect(documents.requiresAcceptanceAfter).toHaveBeenCalledWith(
      tx,
      'AVISO_PRIVACIDAD',
      P1,
      P2,
    );
  });

  it('bloquea un intento nuevo y una compra con aceptación pendiente', async () => {
    const { service, acceptances } = setup(v2, accepted(T1, P1));
    expect(await service.authorize(tx, playerId, 'NEW_ATTEMPT')).toEqual({
      ok: false,
      reason: 'ACCEPTANCE_REQUIRED',
    });
    expect(await service.authorize(tx, playerId, 'PURCHASE')).toEqual({
      ok: false,
      reason: 'ACCEPTANCE_REQUIRED',
    });
    expect(acceptances.listOwned).toHaveBeenCalledWith(tx, playerId, 1);
  });

  it('permite continuar un intento iniciado sin consultar documentos', async () => {
    const { service, documents } = setup(v2, accepted(T1, P1));
    expect(await service.authorize(tx, playerId, 'ONGOING_ATTEMPT')).toEqual({
      ok: true,
    });
    expect(documents.getCurrentSnapshot).not.toHaveBeenCalled();
  });

  it('permite operar cuando la aceptación está al día', async () => {
    const { service } = setup(v2, accepted(T2, P1));
    expect(await service.authorize(tx, playerId, 'PURCHASE')).toEqual({
      ok: true,
    });
  });

  it('un comando toma el bloqueo compartido de la selección vigente', async () => {
    const { service, documents } = setup(v2, accepted(T2, P1));
    await service.authorize(tx, playerId, 'NEW_ATTEMPT', {
      lockCurrentDocuments: true,
    });
    expect(documents.getCurrentForShare).toHaveBeenCalledWith(tx);
    expect(documents.getCurrentSnapshot).not.toHaveBeenCalled();
  });

  it('falla cerrado sin configuración legal vigente', async () => {
    expect(
      await setup(null, accepted(T1, P1)).service.authorize(
        tx,
        playerId,
        'NEW_ATTEMPT',
      ),
    ).toEqual({ ok: false, reason: 'LEGAL_CONFIGURATION_MISSING' });
  });
});
