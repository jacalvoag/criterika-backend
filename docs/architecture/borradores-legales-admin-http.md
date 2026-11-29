# Creación y edición administrativa de borradores legales

## Contrato

| Método | Ruta                                                | Éxito                     |
| ------ | --------------------------------------------------- | ------------------------- |
| POST   | `/api/v1/admin/legal/documents`                     | 201, borrador creado      |
| PUT    | `/api/v1/admin/legal/documents/{documentVersionId}` | 200, borrador reemplazado |

- Requieren sesión de administrador y `ADMIN_MANAGE`. Una sesión de jugador no concede nada. Sin sesión activa: 401 con `WWW-Authenticate: Bearer`; sin permiso: 403. No se exige confirmación reciente de identidad: el contrato la pide para publicar, que queda fuera de este bloque.
- POST exige `Idempotency-Key` (UUID). PUT exige además `If-Match` fuerte `"v<n>"`. La edición reemplaza todo el cuerpo; no es un PATCH parcial.
- Cuerpo `LegalDocumentInput`, exacto: `tipo`, `version`, `contenidoMarkdown`, `tipoCambio`, `finalidades`, todos obligatorios. Cualquier otro campo (`id`, `publicadoEn`, `sha256`, `versionRecurso`, `vigente`, `requiereAceptacion`, autor, fecha) se rechaza.
- Respuesta: exactamente `AdminLegalDocument`, igual que los GET de la consulta administrativa. `publicadoEn` y `sha256` son `null` en un borrador; `versionRecurso` es un número entero seguro. Cabeceras: `Cache-Control: no-store`, `X-Request-Id`, `ETag` fuerte `"v<versionRecurso>"` e `Idempotency-Replayed: false|true`.
- El éxito se escribe con `end()` sobre el JSON serializado, como los GET. No se cambia la configuración global de ETag.

## Validación de entrada

`admin-legal-draft-request.ts`, antes del servicio y del repositorio:

- Estructura incorrecta (no es objeto, falta o sobra un campo, tipo JSON distinto, finalidad mal formada): 400 `INVALID_REQUEST`. La forma de todas las finalidades se revisa antes de aplicar reglas.
- Valores fuera de reglas: 422 `VALIDATION_FAILED`. Enumeraciones `tipo` y `tipoCambio`; versión de 1 a 40 puntos de código; Markdown de 50 a 100000; hasta 30 finalidades; código con el patrón `^[a-z][a-z0-9_]{2,63}$`; códigos únicos; descripción de 1 a 2000; `necesaria: true`; los términos no llevan finalidades.
- La longitud se cuenta en puntos de código Unicode. Se rechazan NUL y sustitutos sin pareja (no representables en UTF-8). No se recorta ni normaliza ningún texto: se guarda y se devuelve tal como llegó.
- Los errores internos del repositorio (`PersistenceInvariantError`) no se convierten en errores del cliente; siguen siendo 500 sanitizados.

## Precondición `If-Match`

- Ausente: 428 `IF_MATCH_REQUIRED`.
- Débil, comodín, lista, cero, ceros a la izquierda u otro formato: 400 `INVALID_REQUEST`.
- Se interpreta con `bigint`, sin redondeo. Una versión mayor que la que puede exponerse como número seguro nunca coincide: se entrega al repositorio como un valor imposible y el resultado es 412 `VERSION_CONFLICT` (o 404 si el documento no existe), nunca un desbordamiento SQL ni un 500.
- Orden de evaluación del repositorio, sin cambios: inexistente (404), versión (412), ya publicado (409), etiqueta duplicada (409). Publicar incrementa la versión, por lo que una edición con la versión anterior a la publicación recibe 412 y con la nueva recibe 409.

## Tamaño del cuerpo HTTP

El analizador JSON por defecto limita a 100 KB y rechazaría un documento válido (100000 puntos de código de 4 bytes son unos 400 KB, y unos 640 KB con 30 finalidades de 2000 puntos). `admin-legal-draft-body-parser.ts` registra un analizador de 2 MiB, activo solo para POST y PUT de estas dos rutas (UUID en la ruta del PUT); cubre incluso un cuerpo con cada punto escapado como `\uXXXX` (unos 1,9 MB). Un cuerpo mayor recibe 413. Las demás rutas conservan los 100 KB: `configureBodyParsing(app)`, llamado desde `main.ts` antes de arrancar, registra primero este analizador y después los valores por defecto del framework. Las pruebas HTTP que necesitan cuerpos grandes lo llaman igual.

El exceso se responde en el propio analizador (corre antes de los guardas, sin abrir transacción ni auditar) con 413 `application/problem+json`, `code: PAYLOAD_TOO_LARGE`, `requestId` igual a `X-Request-Id` y `Cache-Control: no-store`, sin mensaje del analizador ni fragmentos del cuerpo. Un JSON mal formado no se convierte en 413. El 413 está declarado en OpenAPI para ambas operaciones. `express` (5.3.0, la versión que usa `@nestjs/platform-express`) es dependencia directa.

## Transacción, bloqueos y revalidaciones

Una sola transacción `run` (READ COMMITTED) con contexto `ADMINISTRADOR`, actor de la sesión y el `requestId` de la respuesta. Orden de bloqueos:

1. Cuenta (`FOR SHARE`), con comprobación de sesión y reloj nuevo.
2. Fila de sesión (`FOR SHARE`, `lockForRead`), con otra comprobación y reloj nuevo. No se usa `isOwnedActive`, que filtra por jugador.
3. Control de idempotencia (`claim`, que puede esperar a otro titular de la clave).
4. Etiqueta de destino (bloqueo asesor del repositorio).
5. Fila del documento (`FOR UPDATE`) y relaciones.

Se vuelve a autorizar (cuenta, rol y sesión, con un instante nuevo) después del reclamo de clave, y de nuevo tras el trabajo del repositorio, justo antes de confirmar el control. Cualquier rechazo lanza dentro de la transacción: se revierten borrador, finalidades, auditoría y clave. No se añade `runSnapshot`.

## Auditoría

Se conserva la auditoría SQL (`auditar_cambio`): los disparadores registran, en la misma confirmación, actor administrador y `requestId` para documentos, finalidades y finalidades del documento. No hay un segundo sistema de eventos y el contenido no se copia a logs. Si la auditoría falla, toda la operación se revierte.

## Idempotencia

- Ámbito: cuenta y sesión. Método (`POST` o `PUT`; el tipo `IdempotencyIdentity.metodo` se amplió a `PUT`, ya admitido por la restricción SQL) y ruta efectiva, con el UUID en el PUT.
- Huella: cuerpo aceptado y `If-Match` (`null` en POST). Otro cuerpo u otro `If-Match` con la misma clave: 409 `IDEMPOTENCY_KEY_REUSED`.
- Clave en proceso: 409 `REQUEST_IN_PROGRESS` con `Retry-After: 1`. Clave vencida: 409 `STATE_CONFLICT`, sin otra escritura.
- Replay: misma clave, cuerpo y precondición devuelven la respuesta original, su estado (201 o 200) y su ETag, sin escribir ni auditar. Requiere sesión vigente. La respuesta guardada no se reconstruye ni se compara el `If-Match` original con una versión posterior, aunque el borrador se haya editado o publicado después.
- Dos peticiones simultáneas con la misma clave producen un único efecto: la segunda espera al propietario y recupera su resultado.

## Límite de tasa

20 solicitudes por minuto y dirección para cada operación (`admin_legal_draft_create`, `admin_legal_draft_replace`), antes de autenticar y de tocar SQL; 429 con `Retry-After`. Los GET conservan sus 60. El limitador es local al proceso: con varias instancias el límite efectivo se multiplica.

## Pruebas

- Unitarias: entrada y límites Unicode, analizador de cuerpo, servicio (orden de llamadas, cada revalidación, replay, resultados), huella de `PUT`.
- HTTP con servicios simulados: `test/admin-legal-drafts.e2e-spec.ts`.
- Persistencia y concurrencia: `database/tests/borradores-legales-admin-http.integration.ts` y `borradores-legales-admin-http-esperas.integration.ts` (con `helpers/legal-drafts-admin.fixture.ts`). Creación y reemplazo completos con auditoría; replay tras otra edición y tras publicar; clave reutilizada; dos creaciones y dos PUT concurrentes; misma clave en paralelo; edición contra publicación concurrente; esperas reales sobre etiqueta, fila y clave, observadas por PID con el reloj avanzado más allá de la sesión (401 y reversión de todas las tablas) y control positivo; fallo de auditoría provocado con un disparador temporal de la base desechable; fallos posteriores a la escritura.
- Aplicación real con PostgreSQL: `test/admin-legal-drafts-postgres.e2e-spec.ts` (`ADMIN_LEGAL_DRAFTS_HTTP_TEST=1`) y composición en `test/app.e2e-spec.ts`. Confirma que los GET de la consulta administrativa siguen funcionando.
- Mutaciones ejecutadas y restauradas: sin revalidación tras la espera del repositorio, sin revalidación tras el reclamo de clave, `If-Match` fuera de la huella, replay que reevalúa el estado actual y pérdida de atomicidad.

## Límites de la validación real

Solo PostgreSQL local desechable. No se probó contra RDS, SMTP, almacenamiento, varias instancias ni el móvil. No incluye publicación, retirada ni eliminación, y no cierra la publicación legal real.
