import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Module, type DynamicModule } from '@nestjs/common';
import { AppModule } from '../../app.module.js';
import {
  closureDeclared,
  composedAdminOperations,
  contractOperations,
  coverageMarkdown,
  coverageRows,
  declaredButNotComposed,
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
const REPORT = `${root}docs/architecture/admin-informe-final.md`;
const rows = () => coverageRows(openapi, `${root}src`, evidence, AppModule);

describe('cobertura de operaciones administrativas', () => {
  it('el contrato no tiene operaciones duplicadas y la evidencia las cubre todas', () => {
    const operations = contractOperations(openapi);
    expect(operations.length).toBeGreaterThan(0);
    expect(new Set(operations).size).toBe(operations.length);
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

  it('ningún controlador administrativo declarado queda fuera de la composición de AppModule', () => {
    expect(declaredButNotComposed(`${root}src`, AppModule)).toEqual([]);
  });

  it('quitar un controlador de la composición real hace desaparecer sus operaciones', () => {
    const full = composedAdminOperations(AppModule);
    const overview = ['GET /admin/me', 'GET /admin/dashboard'].filter((key) =>
      full.has(key),
    );
    expect(overview).toHaveLength(2);
    const dynamic = (
      Reflect.getMetadata('imports', AppModule) as unknown[]
    ).find(
      (item): item is DynamicModule =>
        typeof item === 'object' &&
        item !== null &&
        'controllers' in item &&
        (item as DynamicModule).controllers?.some(
          (c) => c.name === 'AdminOverviewHttpController',
        ) === true,
    );
    expect(dynamic).toBeDefined();
    @Module({
      imports: [
        {
          ...dynamic!,
          controllers: dynamic!.controllers!.filter(
            (c) => c.name !== 'AdminOverviewHttpController',
          ),
        },
      ],
    })
    class WithoutOverview {}
    const partial = composedAdminOperations(WithoutOverview);
    for (const key of overview) expect(partial.has(key)).toBe(false);
    expect(partial.size).toBe(full.size - overview.length);
  });

  it('la matriz publicada está al día con el contrato y los controladores', () => {
    const expected = coverageMarkdown(rows());
    if (process.env['ADMIN_COVERAGE_UPDATE'] === '1')
      writeFileSync(MATRIX, expected);
    expect(readFileSync(MATRIX, 'utf8')).toBe(expected);
  });

  it('el cumplimiento parcial nombra sus dependencias y el completo no inventa pendientes ocultos', () => {
    for (const r of rows()) {
      const e = r.evidence!;
      if (e.cumplimiento === 'PARCIAL')
        expect(
          e.dependencias.length,
          `${r.key} es parcial sin dependencias`,
        ).toBeGreaterThan(0);
      for (const d of e.dependencias)
        expect(d.trim().length).toBeGreaterThan(5);
    }
  });

  it('los estados de integración y aceptación no se adelantan a la ruta ni entre sí', () => {
    for (const r of rows()) {
      const e = r.evidence!;
      expect(['COMPLETO', 'PARCIAL'], `${r.key} sin cumplimiento`).toContain(
        e.cumplimiento,
      );
      if (!r.registered)
        expect(
          e.integracion,
          `${r.key} sin controlador pero con integración`,
        ).toBe('NO_VERIFICADO');
      if (e.aceptacionOperativa === 'ACEPTADA')
        expect(e.integracion, `${r.key} aceptada sin estar desplegada`).toBe(
          'DESPLEGADO',
        );
      if (e.integracion === 'PR_ABIERTO')
        expect(
          [e.rama, e.pr],
          `${r.key} con PR abierto sin rama o PR`,
        ).not.toContain(null);
      if (e.integracion === 'PR_ABIERTO')
        expect(e.aceptacionOperativa, `${r.key}`).toBe('PENDIENTE');
      if (e.cumplimiento === 'PARCIAL')
        expect(e.aceptacionOperativa, `${r.key} parcial aceptada`).not.toBe(
          'ACEPTADA',
        );
    }
  });

  it('el informe declara el cierre solo si todas las operaciones están aceptadas', () => {
    const report = readFileSync(REPORT, 'utf8');
    const closed = closureDeclared(rows());
    expect(report.includes('No se declara el cierre')).toBe(!closed);
  });

  it('el informe final lista las mismas operaciones, con el mismo estado y evidencia, que la matriz', () => {
    const table = (file: string) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => /^\| (GET|POST|PUT|PATCH|DELETE) /.test(line));
    const matrix = table(MATRIX);
    expect(matrix).toHaveLength(contractOperations(openapi).length);
    expect(table(REPORT)).toEqual(matrix);
  });
});
