# Consulta administrativa de documentos legales

## Contrato

- `GET /api/v1/admin/legal/documents`: lista paginada de borradores, históricos y vigentes, ordenada por UUID ascendente. Consulta `limit+1`; `limit` por defecto 20, rango 1 a 100. Solo se aceptan `cursor` y `limit`; cualquier otro parámetro, repetido o anidado, responde 400 `INVALID_REQUEST`. Un `limit` inválido responde 422 `VALIDATION_FAILED`.
- `GET /api/v1/admin/legal/documents/{documentVersionId}`: detalle. UUID válido inexistente responde 404 `RESOURCE_NOT_FOUND`; UUID mal formado responde 400 sin llegar a SQL.
- Proyección `AdminLegalDocument` con nueve campos: `id`, `tipo`, `version`, `tipoCambio`, `contenidoMarkdown`, `finalidades`, `publicadoEn`, `sha256`, `versionRecurso`. No incluye `requiereAceptacion` ni `vigente`. Markdown y descripciones se devuelven sin normalizar. `publicadoEn` y `sha256` son `null` en borradores. Las fechas van en UTC con `Z`. `versionRecurso` (bigint) se convierte a número solo si es entero seguro; en otro caso responde un 500 controlado.
- Cabeceras: `Cache-Control: no-store` y `X-Request-Id` en todas las respuestas. El detalle incluye `ETag` fuerte `"v<versionRecurso>"`; el listado no lleva ETag.
- La respuesta se escribe con `end()` sobre el JSON serializado para que Express no genere ETag ni 304. `If-None-Match` coincidente, `W/"vN"` o `*` siempre devuelven 200 con cuerpo.

## Permiso y sesión

Requiere sesión de administrador y `ADMIN_MANAGE`. Una sesión de jugador, una cookie, un token vencido o inválido responden 401 con `WWW-Authenticate: Bearer`. La ausencia de permiso responde 403.

## Aislamiento

Cada solicitud usa una transacción `REPEATABLE READ` de lectura y escritura (`runSnapshot`), no de solo lectura, para poder tomar `FOR SHARE`. El ancla del cursor y la página se leen en la misma instantánea. Dentro de la transacción se revalida cuenta, permiso y sesión con reloj nuevo, después de cualquier espera de bloqueo. Como la instantánea se fija en la primera sentencia, se toma además la fila de sesión con `FOR SHARE`; si una revocación se confirmó durante la espera, PostgreSQL responde 40001 y el servicio reintenta una vez en una instantánea nueva. Las lecturas no escriben ni generan eventos de auditoría.

## Cursor

Formato `<payload>.<firma>` en base64url, máximo 512 caracteres. Firma HMAC-SHA256 con dominio exclusivo `criterika:admin-legal-cursor:v1`, ligada al identificador del administrador. Se exigen exactamente los campos `v` y `t` aunque la firma sea válida. Cursor alterado, de otro administrador, de otro dominio o con ancla inexistente responde 400 `INVALID_CURSOR`.

## Límite de tasa

60 solicitudes por minuto por dirección y por operación (`admin_legal_list`, `admin_legal_detail`), aplicado antes de tocar sesión o base de datos; 429 con `Retry-After`. El limitador es local al proceso: con varias instancias el límite efectivo se multiplica.

## Pruebas

- Unitarias: cursor, consulta, proyección, servicio, runner.
- HTTP con mocks: `test/admin-legal-documents.e2e-spec.ts`.
- Persistencia: `database/tests/consulta-documentos-legales-admin-http.integration.ts` (mezcla, finalidades, orden, paginación, ancla inexistente, cursores firmados con campos extra, de otra cuenta y de otro dominio, instantánea con gancho determinista, esperas reales de bloqueo con reloj inyectado, revocación durante la espera, sin escrituras).
- Aplicación real con PostgreSQL: `test/admin-legal-documents-postgres.e2e-spec.ts` (variable `ADMIN_LEGAL_DOCUMENTS_HTTP_TEST=1`) y composición en `test/app.e2e-spec.ts`.
- Comprobaciones de mutación ejecutadas y restauradas: reloj previo a la espera, sin bloqueo de sesión, `READ COMMITTED`, campos extra en el cursor, reserialización con `json()`.

## Límites de la validación real

Se ejecutó solo contra PostgreSQL local desechable. No se probó contra RDS, SMTP, almacenamiento ni varias instancias. No cierra la publicación legal real.
