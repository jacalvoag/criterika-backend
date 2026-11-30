# Diccionario administrativo (A2)

Ocho rutas bajo `/api/v1/admin/terms`, todas con permiso `ADMIN_MANAGE` (sin él, `403`; una ruta que no declare permiso queda cerrada).

| Operación | Ruta | Éxito |
| --- | --- | --- |
| `listAdminTerms` | `GET /admin/terms?cursor&limit&q` | 200 |
| `createTerm` | `POST /admin/terms` | 201 + ETag |
| `getAdminTerm` | `GET /admin/terms/{termId}` | 200 + ETag |
| `updateTerm` | `PATCH /admin/terms/{termId}` | 200 + ETag |
| `deleteDraftTerm` | `DELETE /admin/terms/{termId}` | 204 |
| `publishTerm` | `POST /admin/terms/{termId}/publish` | 200 + ETag |
| `disableTerm` | `POST /admin/terms/{termId}/disable` | 200 + ETag |
| `enableTerm` | `POST /admin/terms/{termId}/enable` | 200 + ETag |

## Archivos

| Pieza | Archivo |
| --- | --- |
| Controlador | `src/modules/dictionary/admin-term-http.controller.ts` |
| Parseo de entrada | `src/modules/dictionary/admin-term-request.ts` |
| Proyección y ETag | `src/modules/dictionary/admin-term-view.ts` |
| Servicio | `src/modules/dictionary/admin-term.service.ts` |
| SQL (existente, ampliado con `tieneCambiosSinPublicar`) | `src/modules/dictionary/repositories/admin-term-{read,write}.repository.ts` |
| Ejecutor de escrituras administrativas (reutilizable por A3 a A10) | `src/modules/security/admin-write-executor.ts` |
| Cursor firmado por recurso (reutilizable) | `src/modules/security/admin-page-cursor.ts` |
| Lectura consistente (A1) | `src/modules/security/admin-snapshot-reader.ts` |
| Límites por dirección | `admin_term_*` en `registration-rate-limiter.ts` (60 por minuto lecturas, 20 escrituras) |

## Entrada

- Lista: solo `cursor`, `limit` (1 a 100, 20 por defecto) y `q` (1 a 120 caracteres, busca en el nombre del borrador sin distinguir mayúsculas). Un parámetro desconocido o repetido es `400`; un `limit` o `q` fuera de rango, `422`. `q` no se registra.
- Escrituras: `Idempotency-Key` (UUID) obligatorio; `If-Match` fuerte `"v<n>"` obligatorio sobre un término existente (ausente `428`, débil, comodín, lista o mal formado `400`, versión distinta `412`). Se validan en este orden: clave, id, `If-Match`, entrada no declarada, cuerpo.
- Cuerpo de creación y corrección: forma incorrecta (no objeto, vacío, campo desconocido, tipo equivocado, `null` donde no cabe) es `400`; texto vacío o solo espacios, con NUL, demasiado largo (por puntos de código) o una fuente que no sea una URL absoluta `http`/`https` de hasta 2048 caracteres es `422`.
- Publicar, deshabilitar y habilitar exigen `{motivo}` de 10 a 500 caracteres; se recorta, y viaja en el contexto administrativo para quedar en el evento de auditoría. Eliminar no recibe cuerpo.
- El administrador es siempre el de la sesión verificada. Nada del cliente lo elige.

## Cambios sin publicar

`tieneCambiosSinPublicar` se calcula en SQL comparando las cinco columnas del borrador contra las publicadas (`IS DISTINCT FROM`) y es verdadero mientras nunca se publicó. Corregir el borrador lo vuelve verdadero; devolver el texto publicado exacto lo vuelve falso. El jugador sigue viendo el texto publicado hasta publicar.

## Estados

`BORRADOR` se publica; publicar de nuevo promueve la corrección sin cambiar el estado (un término deshabilitado sigue deshabilitado). Deshabilitar y habilitar solo aplican a un término ya publicado o deshabilitado; sobre un borrador nunca publicado, `409 STATE_CONFLICT`. Deshabilitar no borra términos ya desbloqueados ni lo publicado. Eliminar solo procede si nunca se publicó y no tiene niveles, revisiones, intentos ni desbloqueos asociados; si no, `409`.

## Paginación

Cursor opaco firmado con HMAC, con dominio propio (`terms`), ligado a la cuenta administradora y al filtro `q`; el ancla es solo el id. Un cursor alterado, de otra cuenta, de otro filtro, de otro recurso o cuyo ancla ya no existe o quedó fuera del filtro es `400 INVALID_CURSOR`; nunca se convierte en la primera página. Las lecturas compuestas corren en una instantánea `REPEATABLE READ` (`AdminSnapshotReader`).

## Escritura: `AdminWriteExecutor`

Una sola transacción con contexto administrativo:

1. Cuenta y sesión en modo compartido, con revalidación y un instante nuevo tras cada espera.
2. Reclama la clave de idempotencia y revalida de nuevo (el reclamo puede esperar a otro titular de la misma clave).
3. Repetición: devuelve el estado y cuerpo confirmados originalmente, sin tocar el término ni auditar de nuevo. Misma clave con otro cuerpo o versión: `409 IDEMPOTENCY_KEY_REUSED`. En curso: `409 REQUEST_IN_PROGRESS` con `Retry-After: 1`. Clave vencida: `409`, nunca un efecto nuevo.
4. Ejecuta el cambio (puede esperar el bloqueo de la fila) y revalida otra vez antes de confirmar la clave.

Todo rechazo, incluida la pérdida de sesión durante una espera, es una excepción: el cambio, las filas de auditoría y la clave se revierten juntos. Una revocación de sesión concurrente espera a la escritura en curso (que tiene la sesión en modo compartido), de modo que la escritura se confirma completa o no se confirma.

Una versión más grande que un entero seguro de JSON nunca coincide: es `412`, no un desbordamiento SQL, y una versión no representable almacenada es un fallo de invariante, no un número redondeado.

## Respuestas

`Cache-Control: no-store` y `X-Request-Id` siempre; `401` con `WWW-Authenticate: Bearer`; `429` por dirección antes de autenticar. Todo éxito se escribe con `end()` para que ni `If-None-Match` ni `If-Match` produzcan `304`. Los errores son Problem Details sin SQL ni datos personales.

## Pruebas

| Capa | Archivo |
| --- | --- |
| Unitarias | `admin-term-request.spec`, `admin-term.service.spec`, `admin-write-executor.spec`, `admin-page-cursor.spec` |
| HTTP con guardas reales | `test/admin-terms.e2e-spec.ts` |
| Aplicación real y PostgreSQL desechable | `test/admin-terms-postgres.e2e-spec.ts` (`ADMIN_TERMS_HTTP_TEST=1`) |

La suite con PostgreSQL observa las esperas con `pg_blocking_pids` (sin pausas fijas) y cubre: revocación mientras espera el bloqueo de la cuenta (sin término, clave ni auditoría), revocación concurrente durante la espera de la fila, dos correcciones simultáneas con la misma versión (una `200`, una `412`), la misma clave enviada dos veces a la vez, repetición con el estado ya cambiado y auditoría con autor y motivo.

Mutaciones comprobadas y restauradas: quitar la revalidación posterior a la persistencia, quitar `q` del vínculo del cursor, forzar `tieneCambiosSinPublicar` en falso y no enviar el motivo al contexto; cada una hace fallar al menos una prueba.

## No ejecutado

Sin cambios de SQL ni de migraciones, por lo que no se ejecutó la suite SQL ni la ruta de actualización. No se probó contra RDS, ni con varias instancias (el límite por dirección es de proceso).
