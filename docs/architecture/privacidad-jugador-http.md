# Privacidad propia del jugador por HTTP (P4)

Implementa `GET /api/v1/privacy/help` (`PUBLICO`) y, con `PRIVACY_SELF_OR_VERIFIED_INTAKE` para el titular autenticado, `GET` y `POST /api/v1/me/privacy/requests`, `GET /api/v1/me/privacy/requests/{requestId}` y `POST /api/v1/me/privacy/requests/{requestId}/messages`. Reutiliza la persistencia y el dominio de `src/operations/privacy/`; no ejecuta el CLI ni comandos de operador desde el controlador. El canal externo (P5), la exportación y la eliminación (P6) quedan fuera de este bloque.

## Piezas

| Pieza | Responsabilidad |
| --- | --- |
| `privacy/player-privacy-http.controller.ts` | Entrada HTTP delgada: encabezados, consulta, cuerpo, ID de ruta y traducción a problem+json. |
| `privacy/player-privacy-input.ts` | `PrivacyRequestInput` y `PrivacyMessageInput` exactos, con errores por campo. |
| `privacy/player-privacy.service.ts` | Transacciones, revalidación de sesión, idempotencia, cursor y códigos de rechazo. |
| `privacy/repositories/player-privacy.repository.ts` | SQL propio del titular: listado, detalle, alta y mensajes; la titularidad forma parte de cada consulta. |
| `privacy/privacy-help.ts` | Ayuda pública desde la configuración del despliegue y el aviso vigente. |
| `operations/privacy/privacy-cases.ts` | `admitPrivacyCase`, extraída de `PrivacyCases.receive`: folio, canal de la cuenta y plazo de respuesta compartidos por el CLI y la ruta del jugador. |
| `economy/player-economy-rate-limit.guard.ts` | Límite por dirección y ruta, antes de `PlayerAuthGuard`. |

## Permiso y titularidad

- La cuenta y la sesión salen del guard; nunca del cuerpo, de la consulta ni del ID. Dentro de cada instantánea o transacción se revalida que la sesión siga vigente y la cuenta `HABILITADA`.
- No se piden permisos de juego, aceptación vigente ni ausencia de sanción: suspensión, bloqueo, oposición o una aceptación pendiente no impiden ejercer el derecho. `CANCELACION_EN_PROCESO` revoca las sesiones; ese titular sigue por el canal externo (P5).
- Detalle y mensajes filtran por `titular_cuenta_id`: un ID ajeno o inexistente es `404 RESOURCE_NOT_FOUND` sin distinguirlos. El listado solo pagina expedientes propios; el ancla del cursor se resuelve dentro de la cuenta.

## Ayuda

`GET /privacy/help` devuelve `PrivacyHelp` con valores reales del despliegue:

| Campo | Origen |
| --- | --- |
| `responsable`, `medioContacto` | `PRIVACY_RESPONSIBLE_NAME`, `PRIVACY_CONTACT_EMAIL` (los mismos del registro). |
| `instruccionesIdentidad` | `PRIVACY_IDENTITY_INSTRUCTIONS` (nuevo). |
| `politicaRetencionUrl` | `PRIVACY_RETENTION_POLICY_URL` (nuevo, `https` absoluta). |
| `avisoVersionId` | Aviso de privacidad vigente publicado. |

Si falta cualquiera de ellos o no hay aviso vigente, responde `503 LEGAL_CONFIGURATION_MISSING`: no se inventa un contacto ni un texto.

## Alta: `POST /me/privacy/requests`

- `Idempotency-Key` obligatoria. Cuerpo que no es objeto: `400`. Propiedades adicionales (cuenta, fechas, estado), enums, longitudes y reglas de negocio: `422 VALIDATION_FAILED` con `errors[]` por ruta.
- `RECTIFICACION` exige de 1 a 4 cambios (`NOMBRE`, `APELLIDOS`, `FECHA_NACIMIENTO`, `CORREO`) sin campos repetidos; los otros tipos no admiten rectificaciones. `finalidadesIds` solo aplica a `OPOSICION` y `REVOCACION`, y cada código debe existir en `finalidades`.
- La rectificación se tramita en el expediente: el perfil no cambia al admitirla. Se guarda con los nombres internos que aplica `PrivacyCases.execute` (`nombre`, `apellidos`, `fecha_nacimiento`, `correo`). Desde P5, `execute` aplica `correo` solo cuando el nuevo correo lo confirma (`docs/architecture/privacidad-canal-externo.md`).
- Una `CANCELACION` de `TODOS_MIS_DATOS` abierta no se duplica: otra igual es `409 PRIVACY_REQUEST_PENDING`. Su ejecución sigue siendo `enqueueCancellation`, el mismo servicio de la eliminación.
- `202` con `PrivacyReceipt` (folio = ID, estado `RECIBIDA`, `limiteRespuestaEn` = recepción + 20 días) e `Idempotency-Replayed`. La recepción es el reloj del servidor tomado después de los bloqueos.

## Mensajes: `POST /me/privacy/requests/{requestId}/messages`

- `Idempotency-Key` obligatoria; la huella usa la ruta con el ID del expediente. `mensaje` de 1 a 2000 caracteres útiles.
- Bloquea el expediente propio (`FOR UPDATE`): un cierre concurrente decide primero. Expediente `COMPLETADA`: `409 STATE_CONFLICT`. Se guarda en `comunicaciones_privacidad` como `SOLICITANTE`; `201` con `PrivacyMessage`.

## Consulta

- `GET` lista con `limit` 1–100 (20 por defecto) y `cursor` opaco versionado, por recepción e ID descendentes. Cursor inválido o ajeno: `400 INVALID_CURSOR`.
- `PrivacyRequest` incluye resolución (`motivo` = explicación al titular), finalidades solicitadas y afectadas, y todos los mensajes del trámite en orden. `completadaEn` toma la ejecución completada o, si la resolución fue improcedente, el cierre que `completeCase` registra (vencimiento de datos − 30 días).

## Transacción e idempotencia

Orden de las escrituras, igual que en aceptaciones y compras: cuenta, sesión, reclamación de la clave, revalidación de la sesión, efecto, revalidación con un instante nuevo y confirmación de la respuesta. Todo rechazo lanza dentro de la transacción, así que expediente, finalidades, mensaje, reclamación y auditoría se revierten juntos. Misma clave con otro cuerpo: `409 IDEMPOTENCY_KEY_REUSED`; en curso: `409 REQUEST_IN_PROGRESS` con `Retry-After: 1`; marca vencida: `409 STATE_CONFLICT`, sin segundo efecto.

## Límite y encabezados

Por dirección y minuto, con el limitador existente: 60 para lecturas y ayuda, 20 para alta y mensajes. Se evalúa antes de la autenticación; al superarlo, `429 RATE_LIMITED` con `Retry-After`. Es local al proceso y supone una sola instancia.

Todas las respuestas llevan `Cache-Control: no-store` y `X-Request-Id`; las exitosas se envían sin `ETag`. Los errores son `application/problem+json` sanitizados y todo `401` incluye `WWW-Authenticate: Bearer`. Ni la descripción ni los mensajes se escriben en logs.

## Validación local

- `npx vitest run src/modules/privacy` (unitarias: entrada, servicio, ayuda).
- `npx vitest run --config ./vitest.config.persistence.ts database/tests/privacidad-jugador.integration.ts` (PostgreSQL 18 local: alta, plazos, titularidad, rectificación sin cambio de perfil, replay y clave simultánea, finalidad desconocida y cancelación duplicada sin efectos, sanción que no bloquea, mensajes y expediente cerrado, sesión revocada durante la espera del bloqueo observada con `pg_blocking_pids`).
- `PRIVACY_HTTP_TEST=1 npx vitest run --config ./vitest.config.e2e.ts test/player-privacy-postgres.e2e-spec.ts` (aplicación real con `AppModule` y PostgreSQL local: ayuda, 401, alta y replay, listado, detalle, mensaje, 404 ajeno, validaciones y conflictos).

## Operación pendiente

Configurar `PRIVACY_IDENTITY_INSTRUCTIONS` y `PRIVACY_RETENTION_POLICY_URL` con valores reales en el servidor; hasta entonces la ayuda responde `503`.
