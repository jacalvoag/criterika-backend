import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { legalDraft } from '../../modules/legal/repositories/legal-document.input.js';
import type { LegalDraftInput } from '../../modules/legal/repositories/legal-document.types.js';

export class LegalBootstrapError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'LegalBootstrapError';
  }
}
export interface LegalPackage {
  estado: 'BORRADOR' | 'APROBADO';
  version: string;
  motivo: string;
  pendientesRevision: string[];
  documents: LegalDraftInput[];
  hashes: string[];
  fingerprint: string;
}
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v: object, names: string[]) =>
  Object.keys(v).sort().join(',') === names.sort().join(',');
export const legalHash = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

export function legalPackageFingerprint(
  bundle: Pick<LegalPackage, 'version' | 'motivo' | 'documents' | 'hashes'>,
) {
  return legalHash(
    JSON.stringify({
      version: bundle.version,
      motivo: bundle.motivo,
      documents: bundle.documents.map((document, index) => ({
        tipo: document.tipo,
        sha256: bundle.hashes[index],
        finalidades: document.finalidades,
      })),
    }),
  );
}

/** Revalidate the publication boundary even when invoked without the CLI file loader. */
export function assertLegalPackageIntegrity(bundle: LegalPackage) {
  try {
    if (
      !['BORRADOR', 'APROBADO'].includes(bundle.estado) ||
      !Array.isArray(bundle.pendientesRevision) ||
      typeof bundle.motivo !== 'string' ||
      Array.from(bundle.motivo).length < 10 ||
      Array.from(bundle.motivo).length > 500 ||
      bundle.documents.length !== 2 ||
      bundle.hashes.length !== 2 ||
      bundle.documents[0].tipo !== 'AVISO_PRIVACIDAD' ||
      bundle.documents[1].tipo !== 'TERMINOS'
    )
      throw new Error();
    for (let i = 0; i < 2; i++) {
      const document = legalDraft(bundle.documents[i]);
      if (
        document.version !== bundle.version ||
        document.tipoCambio !== 'CONTRACTUAL' ||
        legalHash(document.contenidoMarkdown) !== bundle.hashes[i]
      )
        throw new Error();
    }
    if (
      !bundle.documents[0].finalidades.length ||
      legalPackageFingerprint(bundle) !== bundle.fingerprint
    )
      throw new Error();
  } catch {
    throw new LegalBootstrapError('LEGAL_PACKAGE_INTEGRITY_INVALID');
  }
}

/** Preserve exact UTF-8 bytes: no trimming, BOM removal, newline or Unicode rewriting. */
export function loadLegalPackage(path: string): LegalPackage {
  let manifest: unknown, directory: string;
  try {
    const file = realpathSync(path);
    directory = dirname(file);
    if (statSync(file).size > 65536) throw new Error();
    manifest = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new LegalBootstrapError('LEGAL_MANIFEST_UNREADABLE_OR_INVALID');
  }
  if (
    !object(manifest) ||
    !keys(manifest, [
      'formato',
      'estado',
      'version',
      'motivo',
      'pendientesRevision',
      'documentos',
      'finalidades',
    ]) ||
    manifest.formato !== 1 ||
    !['BORRADOR', 'APROBADO'].includes(manifest.estado as string) ||
    typeof manifest.version !== 'string' ||
    typeof manifest.motivo !== 'string' ||
    Array.from(manifest.motivo).length < 10 ||
    Array.from(manifest.motivo).length > 500 ||
    !Array.isArray(manifest.pendientesRevision) ||
    manifest.pendientesRevision.length > 30 ||
    manifest.pendientesRevision.some(
      (v) => typeof v !== 'string' || !v.trim() || v.length > 2000,
    ) ||
    !Array.isArray(manifest.documentos) ||
    manifest.documentos.length !== 2 ||
    !Array.isArray(manifest.finalidades) ||
    manifest.finalidades.length === 0
  )
    throw new LegalBootstrapError('LEGAL_MANIFEST_INVALID');
  const documents: LegalDraftInput[] = [],
    hashes: string[] = [];
  for (const entry of [...manifest.documentos].sort((a, b) =>
    String(a?.tipo).localeCompare(String(b?.tipo)),
  )) {
    if (
      !object(entry) ||
      !keys(entry, ['tipo', 'archivo', 'sha256']) ||
      !['TERMINOS', 'AVISO_PRIVACIDAD'].includes(entry.tipo as string) ||
      typeof entry.archivo !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.md$/.test(entry.archivo) ||
      typeof entry.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(entry.sha256)
    )
      throw new LegalBootstrapError('LEGAL_DOCUMENT_INVALID');
    let content: string;
    try {
      const file = realpathSync(join(directory, entry.archivo));
      if (
        dirname(file) !== directory ||
        !statSync(file).isFile() ||
        statSync(file).size > 512000
      )
        throw new Error();
      const bytes = readFileSync(file);
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (!Buffer.from(content, 'utf8').equals(bytes)) throw new Error();
    } catch {
      throw new LegalBootstrapError(
        'LEGAL_DOCUMENT_UNREADABLE_OR_ENCODING_INVALID',
      );
    }
    if (legalHash(content) !== entry.sha256)
      throw new LegalBootstrapError('LEGAL_DOCUMENT_HASH_MISMATCH');
    try {
      documents.push(
        legalDraft({
          tipo: entry.tipo as LegalDraftInput['tipo'],
          version: manifest.version,
          contenidoMarkdown: content,
          tipoCambio: 'CONTRACTUAL',
          finalidades:
            entry.tipo === 'AVISO_PRIVACIDAD'
              ? (manifest.finalidades as LegalDraftInput['finalidades'])
              : [],
        }),
      );
    } catch {
      throw new LegalBootstrapError('LEGAL_DOCUMENT_OR_PURPOSES_INVALID');
    }
    hashes.push(entry.sha256);
  }
  if (new Set(documents.map((d) => d.tipo)).size !== 2)
    throw new LegalBootstrapError('LEGAL_DOCUMENT_PAIR_REQUIRED');
  const fingerprint = legalPackageFingerprint({
    version: manifest.version,
    motivo: manifest.motivo,
    documents,
    hashes,
  });
  return {
    estado: manifest.estado as LegalPackage['estado'],
    version: manifest.version,
    motivo: manifest.motivo,
    pendientesRevision: [...manifest.pendientesRevision],
    documents,
    hashes,
    fingerprint,
  };
}

export function legalPackageReport(bundle: LegalPackage) {
  const blockers: string[] = [];
  if (bundle.estado !== 'APROBADO') blockers.push('LEGAL_PACKAGE_DRAFT');
  if (bundle.pendientesRevision.length) blockers.push('LEGAL_REVIEW_PENDING');
  if (
    bundle.documents.some((d) =>
      /^Versión propuesta:|^Última actualización del borrador:/m.test(
        d.contenidoMarkdown,
      ),
    )
  )
    blockers.push('LEGAL_TEXT_DRAFT');
  return {
    status: blockers.length ? ('review_required' as const) : ('ready' as const),
    fingerprint: bundle.fingerprint,
    version: bundle.version,
    pendingReviewCount: bundle.pendientesRevision.length,
    documents: bundle.documents.map((d, i) => ({
      tipo: d.tipo,
      sha256: bundle.hashes[i],
      purposes: d.finalidades.length,
    })),
    blockers,
  };
}
