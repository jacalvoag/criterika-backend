import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  loadLegalPackage,
  legalPackageReport,
  legalHash,
  assertLegalPackageIntegrity,
} from './legal-package.js';

let dir: string;
const content =
  '# Documento ficticio\n\nTexto ficticio suficientemente largo para probar la carga inicial legal de Criterika.\n';
function fixture() {
  writeFileSync(join(dir, 'terms.md'), content);
  writeFileSync(join(dir, 'notice.md'), content.replaceAll('\n', '\r\n'));
  const manifest = {
    formato: 1,
    estado: 'APROBADO',
    version: 'prueba-1',
    motivo: 'Publicación ficticia para pruebas de carga.',
    pendientesRevision: [] as string[],
    documentos: [
      { tipo: 'TERMINOS', archivo: 'terms.md', sha256: legalHash(content) },
      {
        tipo: 'AVISO_PRIVACIDAD',
        archivo: 'notice.md',
        sha256: legalHash(content.replaceAll('\n', '\r\n')),
      },
    ],
    finalidades: [
      {
        id: 'cuenta',
        descripcion: 'Operación ficticia de cuenta para prueba.',
        necesaria: true,
      },
    ],
  };
  writeFileSync(join(dir, 'bundle.json'), JSON.stringify(manifest));
  return manifest;
}
const save = (manifest: unknown) =>
  writeFileSync(join(dir, 'bundle.json'), JSON.stringify(manifest));
const load = () => loadLegalPackage(join(dir, 'bundle.json'));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'criterika-legal-package-'));
  fixture();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('valida el par, conserva CRLF y calcula una huella estable sin normalizar texto', () => {
  const bundle = load();
  expect(bundle.documents.map((d) => d.tipo)).toEqual([
    'AVISO_PRIVACIDAD',
    'TERMINOS',
  ]);
  expect(bundle.documents[0].contenidoMarkdown).toBe(
    content.replaceAll('\n', '\r\n'),
  );
  expect(legalPackageReport(bundle).status).toBe('ready');
  expect(() => assertLegalPackageIntegrity(bundle)).not.toThrow();
  expect(load().fingerprint).toBe(bundle.fingerprint);
});
it('separa validez técnica de aprobación editorial', () => {
  const manifest = fixture();
  manifest.estado = 'BORRADOR';
  manifest.pendientesRevision = ['Revisión ficticia'];
  save(manifest);
  const report = legalPackageReport(load());
  expect(report.status).toBe('review_required');
  expect(report.blockers).toEqual([
    'LEGAL_PACKAGE_DRAFT',
    'LEGAL_REVIEW_PENDING',
  ]);
  expect(JSON.stringify(report)).not.toContain('Revisión ficticia');
});
it('un texto marcado como borrador sigue bloqueado aunque cambie la bandera del manifiesto', () => {
  const manifest = fixture(),
    text = 'Versión propuesta: prueba-1.\n\n' + content;
  writeFileSync(join(dir, 'terms.md'), text);
  manifest.documentos[0].sha256 = legalHash(text);
  save(manifest);
  expect(legalPackageReport(load()).blockers).toContain('LEGAL_TEXT_DRAFT');
});
it('no acepta un texto modificado con la huella anterior', () => {
  writeFileSync(join(dir, 'terms.md'), content + 'Cambio');
  expect(load).toThrow('LEGAL_DOCUMENT_HASH_MISMATCH');
});
it.each(['../privado.md', '/privado.md', 'terms.md.txt'])(
  'rechaza rutas o extensiones inesperadas: %s',
  (archivo) => {
    const manifest = fixture();
    manifest.documentos[0].archivo = archivo;
    save(manifest);
    expect(load).toThrow('LEGAL_DOCUMENT_INVALID');
  },
);
it.skipIf(process.platform === 'win32')(
  'rechaza un enlace a contenido fuera del paquete',
  () => {
    const outside = join(tmpdir(), 'criterika-outside-' + Date.now() + '.md');
    writeFileSync(outside, content);
    try {
      rmSync(join(dir, 'terms.md'));
      symlinkSync(outside, join(dir, 'terms.md'));
      expect(load).toThrow('LEGAL_DOCUMENT_UNREADABLE_OR_ENCODING_INVALID');
    } finally {
      rmSync(outside, { force: true });
    }
  },
);
it('rechaza UTF-8 inválido y BOM de contenido en lugar de cambiar los bytes', () => {
  writeFileSync(join(dir, 'terms.md'), Buffer.from([0xff]));
  expect(load).toThrow('LEGAL_DOCUMENT_UNREADABLE_OR_ENCODING_INVALID');
  writeFileSync(join(dir, 'terms.md'), '\uFEFF' + content);
  expect(load).toThrow('LEGAL_DOCUMENT_UNREADABLE_OR_ENCODING_INVALID');
});
it('rechaza tipos duplicados, finalidades opcionales y propiedades desconocidas', () => {
  let m = fixture();
  m.documentos[0].tipo = 'AVISO_PRIVACIDAD';
  save(m);
  expect(load).toThrow('LEGAL_DOCUMENT_PAIR_REQUIRED');
  m = fixture();
  m.finalidades[0].necesaria = false;
  save(m);
  expect(load).toThrow('LEGAL_DOCUMENT_OR_PURPOSES_INVALID');
  m = fixture();
  save({ ...m, contrasena: 'No debe admitirse' });
  expect(load).toThrow('LEGAL_MANIFEST_INVALID');
});
it('la frontera de publicación rechaza alteraciones del contenido o huella en memoria', () => {
  const b = load();
  b.documents[0].contenidoMarkdown += 'Otro texto';
  expect(() => assertLegalPackageIntegrity(b)).toThrow(
    'LEGAL_PACKAGE_INTEGRITY_INVALID',
  );
});
it('errores de archivo no reflejan rutas ni contenido', () => {
  writeFileSync(join(dir, 'bundle.json'), '{"dato_privado":');
  expect(load).toThrow('LEGAL_MANIFEST_UNREADABLE_OR_INVALID');
  expect(readFileSync(join(dir, 'terms.md'), 'utf8')).toBe(content);
});
