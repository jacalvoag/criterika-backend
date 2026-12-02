# Publicación legal administrativa (A10)

`POST /api/v1/admin/legal/documents/{documentVersionId}/publish` publica un borrador legal y lo vuelve la versión vigente de su tipo. Exige `ADMIN_MANAGE`, `Idempotency-Key`, `If-Match` con la versión del recurso y una confirmación de identidad de esta sesión de los últimos cinco minutos (`403 REAUTHENTICATION_REQUIRED`). El cuerpo es `{ "motivo": "..." }` (10 a 500 caracteres) y queda como motivo de la auditoría.

Reutiliza `PostgresLegalPublicationRepository`, el mismo que usa la publicación inicial del operador. El servicio (`AdminLegalPublicationService`) entra por `AdminWriteExecutor` con `runSensitiveAdminWrite`: reclama la clave, comprueba la identidad reciente al reclamarla y de nuevo antes de confirmar, y confirma juntos el cambio, la auditoría y la clave.

## Qué hace

1. Bloquea la publicación legal (cerrojo consultivo `criterika:legal:current:v1`) y las filas vigentes y la del borrador.
2. Compara la versión del recurso (`412`) y rechaza lo ya publicado (`409 STATE_CONFLICT`).
3. Valida el contenido y las finalidades; un aviso de privacidad sin finalidades es `422`.
4. Calcula el sha256 del Markdown guardado y deja la versión anterior del mismo tipo como no vigente, sin borrarla; la nueva queda vigente con `publicada_en` del servidor.
5. Responde el documento con `ETag: "v<versión>"`. La respuesta de una repetición con la misma clave es la guardada.

## Aceptación

La petición no decide si se exige una nueva aceptación; la decide el servidor según el tipo de cambio: `CONTRACTUAL` y `NUEVA_FINALIDAD` la exigen, y un cambio `EDITORIAL` que no añade finalidades no la fuerza. Publicar no registra aceptaciones por nadie: las ya existentes no se tocan y las personas aceptan la nueva versión cuando corresponde.

## Configuración

Si faltan el responsable, el correo de contacto válido o el domicilio de privacidad (`PRIVACY_RESPONSIBLE_NAME`, `PRIVACY_CONTACT_EMAIL`, `PRIVACY_POSTAL_ADDRESS`) la respuesta es `503 LEGAL_CONFIGURATION_MISSING` y no cambia nada.

## Pruebas

`test/admin-legal-publication-postgres.e2e-spec.ts` (`ADMIN_LEGAL_PUBLISH_HTTP_TEST=1`, PostgreSQL local desechable): publicación editorial, contractual y con nueva finalidad; conservación de la versión anterior y del hash; repetición de la clave; versión, estado y forma; identidad reciente; configuración ausente; fallo de auditoría; dos publicaciones simultáneas del mismo tipo; sesión de jugador.
