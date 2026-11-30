import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  contractOperations,
  coverageMarkdown,
  coverageRows,
  type EvidenceFile,
} from './admin-coverage.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const openapi = readFileSync(
  `${root}docs/openapi/criterika_openapi_v1.yaml`,
  'utf8',
);
const evidence = JSON.parse(
  readFileSync(
    `${root}docs/architecture/admin-cobertura-evidencia.json`,
    'utf8',
  ),
) as EvidenceFile;
const MATRIX = `${root}docs/architecture/admin-cobertura.md`;
const rows = () => coverageRows(openapi, `${root}src`, evidence);

describe('cobertura de operaciones administrativas', () => {
  it('el contrato declara las 83 operaciones bajo /admin y la evidencia las cubre todas', () => {
    const operations = contractOperations(openapi);
    expect(operations).toHaveLength(83);
    expect(new Set(operations).size).toBe(83);
    expect(Object.keys(evidence).sort()).toEqual([...operations].sort());
  });

  it('toda operación con controlador registrado tiene evidencia o era existente', () => {
    for (const r of rows().filter((row) => row.registered))
      expect(
        r.evidence?.evidencia,
        `${r.key} está registrada sin evidencia`,
      ).toBeTruthy();
  });

  it('ninguna operación se marca con evidencia propia sin controlador registrado', () => {
    for (const r of rows().filter((row) => !row.registered))
      expect(
        r.evidence?.rama,
        `${r.key} dice tener rama pero no hay controlador`,
      ).toBeNull();
  });

  it('las operaciones iniciales existentes siguen registradas', () => {
    for (const r of rows().filter(
      (row) => row.evidence?.estadoInicial === 'EXISTENTE',
    ))
      expect(r.registered, `${r.key} dejó de estar registrada`).toBe(true);
  });

  it('la matriz publicada está al día con el contrato y los controladores', () => {
    const expected = coverageMarkdown(rows());
    if (process.env['ADMIN_COVERAGE_UPDATE'] === '1')
      writeFileSync(MATRIX, expected);
    expect(readFileSync(MATRIX, 'utf8')).toBe(expected);
  });
});
