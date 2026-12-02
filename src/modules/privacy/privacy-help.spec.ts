import type { PoolClient } from 'pg';
import {
  PrivacyHelpService,
  type PrivacyHelpSettings,
} from './privacy-help.js';

const NOTICE = '00000000-0000-4000-8000-000000000102';
const settings: PrivacyHelpSettings = {
  responsibleName: 'Responsable ficticio',
  contactEmail: 'ficticio@example.invalid',
  postalAddress: 'Domicilio ficticio',
  identityInstructions: 'Instrucciones ficticias.',
  retentionPolicyUrl: 'https://example.invalid/retencion',
};
const service = (
  s: PrivacyHelpSettings,
  snapshot: { privacyVersionId: string } | null = {
    privacyVersionId: NOTICE,
  },
) =>
  new PrivacyHelpService(
    s,
    { read: (work) => work({} as PoolClient) },
    { getCurrentSnapshot: async () => snapshot },
  );

describe('PrivacyHelpService', () => {
  it('proyecta solo datos configurados y el aviso vigente', async () => {
    expect(await service(settings).help()).toEqual({
      responsable: 'Responsable ficticio',
      medioContacto: 'ficticio@example.invalid',
      instruccionesIdentidad: 'Instrucciones ficticias.',
      politicaRetencionUrl: 'https://example.invalid/retencion',
      avisoVersionId: NOTICE,
    });
  });

  it.each([
    ['responsibleName', ''],
    ['contactEmail', 'sin-arroba'],
    ['postalAddress', ''],
    ['identityInstructions', ''],
    ['retentionPolicyUrl', ''],
    ['retentionPolicyUrl', 'http://example.invalid/retencion'],
    ['retentionPolicyUrl', 'no es url'],
    ['responsibleName', 'x'.repeat(121)],
  ] as const)(
    '%s=%j sin configurar: no inventa contacto (null)',
    async (k, v) => {
      expect(await service({ ...settings, [k]: v }).help()).toBeNull();
    },
  );

  it('sin aviso publicado: null', async () => {
    expect(await service(settings, null).help()).toBeNull();
  });
});
