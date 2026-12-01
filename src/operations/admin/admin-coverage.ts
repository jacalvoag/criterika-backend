import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RequestMethod, type DynamicModule, type Type } from '@nestjs/common';
import {
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants.js';

export interface CoverageEvidence {
  bloque: string;
  estadoInicial: 'EXISTENTE' | 'PENDIENTE';
  rama: string | null;
  pr: string | null;
  evidencia: string | null;
  /** Whether the code fulfils the contract of the operation, apart from where it runs. */
  cumplimiento: 'COMPLETO' | 'PARCIAL';
  /** What is still needed for it to work where it must; required when the fulfilment is partial. */
  dependencias: string[];
  /** Where the change stands. Only DESPLEGADO and FUSIONADO mean it is on develop or deployed. */
  integracion:
    'EXISTENTE' | 'PR_ABIERTO' | 'FUSIONADO' | 'DESPLEGADO' | 'NO_VERIFICADO';
  /** Acceptance by the operator in the real environment. */
  aceptacionOperativa: 'ACEPTADA' | 'PENDIENTE' | 'NO_VERIFICADA';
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

type ModuleRef = Type | DynamicModule | { forwardRef: () => Type };

const joinPath = (...parts: string[]) =>
  '/' +
  parts
    .flatMap((part) => part.split('/'))
    .filter((segment) => segment !== '')
    .join('/');

/**
 * Controller classes reachable from `root` through the module graph that Nest
 * would instantiate: static imports, dynamic modules and forward references.
 * A controller file that no module lists is not part of the result.
 */
export function composedControllers(root: Type): Set<Type> {
  const controllers = new Set<Type>();
  const visited = new Set<Type>();
  const visit = (ref: ModuleRef) => {
    if ('forwardRef' in ref) return visit(ref.forwardRef());
    const dynamic = 'module' in ref ? ref : undefined;
    const moduleClass = dynamic ? dynamic.module : (ref as Type);
    const list = (key: string, extra: unknown) =>
      [
        ...((Reflect.getMetadata(key, moduleClass) as unknown[] | undefined) ??
          []),
        ...((extra as unknown[] | undefined) ?? []),
      ] as never[];
    for (const controller of list(
      MODULE_METADATA.CONTROLLERS,
      dynamic?.controllers,
    ) as Type[])
      controllers.add(controller);
    if (!visited.has(moduleClass)) {
      visited.add(moduleClass);
      for (const imported of list(
        MODULE_METADATA.IMPORTS,
        dynamic?.imports,
      ) as ModuleRef[])
        visit(imported);
    } else if (dynamic?.imports) {
      for (const imported of dynamic.imports as ModuleRef[]) visit(imported);
    }
  };
  visit(root);
  return controllers;
}

/** Operations under /admin whose controller is part of the real module composition. */
export function composedAdminOperations(root: Type): Set<string> {
  const operations = new Set<string>();
  for (const controller of composedControllers(root)) {
    const base = Reflect.getMetadata(PATH_METADATA, controller) as
      string | string[] | undefined;
    const prefix = joinPath(...[base ?? ''].flat());
    const adminBase = /^\/api\/v1(\/admin(?:\/.*)?)$/.exec(prefix);
    if (!adminBase) continue;
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler = controller.prototype[name] as object;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as
        RequestMethod | undefined;
      if (method === undefined || typeof handler !== 'function') continue;
      const sub = [
        (Reflect.getMetadata(PATH_METADATA, handler) as
          string | string[] | undefined) ?? '',
      ].flat();
      const verb = RequestMethod[method];
      if (verb === undefined || verb === 'ALL') continue;
      operations.add(
        `${verb} ${normalize(joinPath(adminBase[1] ?? '', ...sub))}`,
      );
    }
  }
  return operations;
}

/** Declared in a controller file but missing from the composition: dead routes. */
export function declaredButNotComposed(srcDir: string, root: Type): string[] {
  const composed = composedAdminOperations(root);
  return [...registeredAdminOperations(srcDir)]
    .filter((key) => !composed.has(key))
    .sort();
}

export function coverageRows(
  openapi: string,
  srcDir: string,
  evidence: EvidenceFile,
  root: Type,
): CoverageRow[] {
  const declared = registeredAdminOperations(srcDir);
  const composed = composedAdminOperations(root);
  const registered = new Set([...declared].filter((key) => composed.has(key)));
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

/** The administrative closure is declared only when every operation is accepted in the real environment. */
export function closureDeclared(rows: CoverageRow[]): boolean {
  return rows.every(
    (r) => r.registered && r.evidence?.aceptacionOperativa === 'ACEPTADA',
  );
}

export function coverageMarkdown(rows: CoverageRow[]): string {
  const done = rows.filter((r) => r.registered).length;
  const count = (test: (e: CoverageEvidence) => boolean) =>
    rows.filter((r) => r.registered && r.evidence && test(r.evidence)).length;
  const lines = [
    '# Cobertura de operaciones administrativas',
    '',
    'Generado por `src/operations/admin/admin-coverage.spec.ts` a partir de `docs/openapi/criterika_openapi_v1.yaml`, de los controladores declarados bajo `/api/v1/admin` que además forman parte de la composición real de `AppModule` (módulos importados, incluidos los dinámicos) y de `docs/architecture/admin-cobertura-evidencia.json`. «Definido en OpenAPI» no cuenta como implementado: solo hay «Implementada» cuando existe un controlador declarado y compuesto en `AppModule`, y la evidencia indica qué lo prueba.',
    '',
    'Para regenerar: `ADMIN_COVERAGE_UPDATE=1 npx vitest run src/operations/admin/admin-coverage.spec.ts`.',
    '',
    `Operaciones bajo \`/admin\`: ${rows.length}. Con controlador registrado: ${done}. Pendientes: ${rows.length - done}.`,
    '',
    'Estados que esta matriz distingue; ninguno implica al siguiente:',
    '',
    '- **Estado**: la ruta tiene controlador declarado y compuesto en `AppModule`. No dice que el comportamiento esté completo.',
    '- **Cumplimiento**: `COMPLETO` si el código cubre el contrato de la operación; `PARCIAL` si falta una parte, y entonces `Dependencias` la nombra.',
    '- **Dependencias**: lo que falta fuera del código (migraciones por aplicar, correo real, almacenamiento real) o paridad pendiente.',
    '- **Integración**: `EXISTENTE`, `PR_ABIERTO`, `FUSIONADO`, `DESPLEGADO` o `NO_VERIFICADO` (no comprobado desde este entorno).',
    '- **Aceptación operativa**: `ACEPTADA` solo cuando quien opera el entorno real la verificó; `PENDIENTE` o `NO_VERIFICADA` en otro caso.',
    '- **Evidencia**: las pruebas incluidas; su resultado está en el informe final, no en esta columna.',
    '',
    `Resumen: registradas ${done}; cumplimiento completo ${count((e) => e.cumplimiento === 'COMPLETO')} y parcial ${count((e) => e.cumplimiento === 'PARCIAL')}; con PR abierto ${count((e) => e.integracion === 'PR_ABIERTO')}; desplegadas ${count((e) => e.integracion === 'DESPLEGADO')}; aceptadas operativamente ${count((e) => e.aceptacionOperativa === 'ACEPTADA')}. ${closureDeclared(rows) ? 'Cierre administrativo: todas las operaciones aceptadas.' : 'No se declara el cierre administrativo: hay operaciones sin aceptación operativa.'}`,
    '',
    '| Método | Ruta relativa a `/api/v1` | Bloque | Estado | Cumplimiento | Dependencias | Integración | Aceptación operativa | Rama / PR | Evidencia |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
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
      `| ${r.method} | \`${r.path}\` | ${e?.bloque ?? '—'} | ${state} | ${e?.cumplimiento ?? '—'} | ${e?.dependencias.length ? e.dependencias.join('; ') : '—'} | ${e?.integracion ?? '—'} | ${e?.aceptacionOperativa ?? '—'} | ${where || '—'} | ${e?.evidencia ?? '—'} |`,
    );
  }
  return lines.join('\n') + '\n';
}
