import type { PoolClient } from 'pg';
import {
  isPrivacyConfigured,
  type RegistrationPrivacyConfiguration,
} from '../legal/repositories/legal-privacy.configuration.js';

export interface PrivacyHelpSettings extends RegistrationPrivacyConfiguration {
  identityInstructions: string;
  retentionPolicyUrl: string;
}
export interface PrivacyHelp {
  responsable: string;
  medioContacto: string;
  instruccionesIdentidad: string;
  politicaRetencionUrl: string;
  avisoVersionId: string;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * GET /privacy/help. The contract requires real operation data, so every
 * value comes from the deployment configuration and the published notice;
 * without them the route answers 503 instead of a placeholder contact.
 */
export class PrivacyHelpService {
  constructor(
    private readonly settings: PrivacyHelpSettings,
    private readonly runner: {
      read<T>(work: (tx: PoolClient) => Promise<T>): Promise<T>;
    },
    private readonly legal: {
      getCurrentSnapshot(
        tx: PoolClient,
      ): Promise<{ privacyVersionId: string } | null>;
    },
  ) {}

  async help(): Promise<PrivacyHelp | null> {
    const s = this.settings;
    if (
      !isPrivacyConfigured(s) ||
      s.responsibleName.length > 120 ||
      s.contactEmail.length > 254 ||
      !s.identityInstructions ||
      s.identityInstructions.length > 2000 ||
      !isHttpsUrl(s.retentionPolicyUrl)
    )
      return null;
    const current = await this.runner.read((tx) =>
      this.legal.getCurrentSnapshot(tx),
    );
    if (!current) return null;
    return {
      responsable: s.responsibleName,
      medioContacto: s.contactEmail,
      instruccionesIdentidad: s.identityInstructions,
      politicaRetencionUrl: s.retentionPolicyUrl,
      avisoVersionId: current.privacyVersionId,
    };
  }
}
