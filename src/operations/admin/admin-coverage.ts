import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface CoverageEvidence {
  bloque: string;
  estadoInicial: 'EXISTENTE' | 'PENDIENTE';
  rama: string | null;
  pr: string | null;
  evidencia: string | null;
}
export type EvidenceFile = Record<string, CoverageEvidence>;
export interface CoverageRow {
  key: string;
  method: string;
  path: string;
  registered: boolean;
  evidence: CoverageEvidence | undefined;
}

/** `{param}` and `:param` are the same route: names are not compared. */
const normalize = (path: string) =>
  path.replace(/\{[^}]+\}|:[A-Za-z]\w*/g, '{}');

/** Operations under /admin declared by the OpenAPI contract, in file order. */
export function contractOperations(openapi: string): string[] {
  const operations: string[] = [];
  let current: string | null = null;
  let inPaths = false;
  for (const line of openapi.split('\n')) {
    if (/^paths:\s*$/.test(line)) inPaths = true;
    else if (inPaths && /^\S/.test(line)) inPaths = false;
    if (!inPaths) continue;
    const route = /^ {2}(\/\S*):\s*$/.exec(line);
    if (route) current = route[1] ?? null;
    const method = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (method && current?.startsWith('/admin'))
      operations.push(`${method[1]!.toUpperCase()} ${current}`);
  }
  return operations;
}

function controllerFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return controllerFiles(full);
    return name.endsWith('.controller.ts') ? [full] : [];
  });
}

/** Routes under /api/v1/admin registered by controller decorators, as `METHOD /admin/...`. */
export function registeredAdminOperations(srcDir: string): Set<string> {
  const registered = new Set<string>();
  for (const file of controllerFiles(srcDir)) {
    const source = readFileSync(file, 'utf8');
    const prefix = /@Controller\(\s*'api\/v1(\/admin[^']*)'\s*\)/.exec(source);
    if (!prefix) continue;
    const base = prefix[1] ?? '';
    for (const m of source.matchAll(
      /@(Get|Post|Put|Patch|Delete)\(\s*(?:'([^']*)')?\s*\)/g,
    )) {
      const sub = m[2] ? `/${m[2]}` : '';
      registered.add(`${m[1]!.toUpperCase()} ${normalize(base + sub)}`);
    }
  }
  return registered;
}

export function coverageRows(
  openapi: string,
  srcDir: string,
  evidence: EvidenceFile,
): CoverageRow[] {
  const registered = registeredAdminOperations(srcDir);
  return contractOperations(openapi).map((key) => {
    const [method = '', path = ''] = key.split(' ');
    return {
      key,
      method,
      path,
      registered: registered.has(`${method} ${normalize(path)}`),
      evidence: evidence[key],
    };
  });
}

export function coverageMarkdown(rows: CoverageRow[]): string {
  const done = rows.filter((r) => r.registered).length;
  const lines = [
    '# Cobertura de operaciones administrativas',
    '',
    'Generado por `src/operations/admin/admin-coverage.spec.ts` a partir de `docs/openapi/criterika_openapi_v1.yaml`, de los controladores registrados bajo `/api/v1/admin` y de `docs/architecture/admin-cobertura-evidencia.json`. «Definido en OpenAPI» no cuenta como implementado: solo hay «Implementada» cuando existe un controlador registrado, y la evidencia indica qué lo prueba.',
    '',
    'Para regenerar: `ADMIN_COVERAGE_UPDATE=1 npx vitest run src/operations/admin/admin-coverage.spec.ts`.',
    '',
    `Operaciones bajo \`/admin\`: ${rows.length}. Con controlador registrado: ${done}. Pendientes: ${rows.length - done}.`,
    '',
    '| Método | Ruta relativa a `/api/v1` | Bloque | Estado | Rama / PR | Evidencia |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    const e = r.evidence;
    const state = r.registered
      ? e?.estadoInicial === 'EXISTENTE'
        ? 'Implementada (existente)'
        : 'Implementada'
      : 'Pendiente';
    const where = [e?.rama && `\`${e.rama}\``, e?.pr]
      .filter(Boolean)
      .join(' · ');
    lines.push(
      `| ${r.method} | \`${r.path}\` | ${e?.bloque ?? '—'} | ${state} | ${where || '—'} | ${e?.evidencia ?? '—'} |`,
    );
  }
  return lines.join('\n') + '\n';
}
