# Privacidad administrativa (A9)

Nueve operaciones de `/api/v1/admin/privacy`, todas con el permiso `ADMIN_PRIVACY`. Código en `src/modules/privacy`; la lógica de caso que ya usaba el operador (`PrivacyCases`, `PersonalExport`, cierre y pasos de ejecución) se reutiliza, no se copia.

| Operación | Precondiciones | Respuesta |
| --- | --- | --- |
| `GET /requests` | filtros `estado`, `tipo`, `cursor`, `limit` | 200, más reciente primero |
| `GET /requests/{requestId}` | — | 200 con `ETag: "v<versión>"` |
| `POST /requests/{requestId}/identity-checks` | `Idempotency-Key`, `If-Match` | 200 expediente |
| `POST /requests/{requestId}/messages` | `Idempotency-Key`, `If-Match` | 201 mensaje |
| `POST /requests/{requestId}/extensions` | `Idempotency-Key`, `If-Match` | 200 expediente |
| `POST /requests/{requestId}/resolutions` | `Idempotency-Key`, `If-Match`, identidad reciente | 200 expediente |
| `POST /requests/{requestId}/executions` | `Idempotency-Key`, `If-Match`, identidad reciente | 202 ejecución |
| `GET /executions/{privacyExecutionId}` | — | 200 ejecución |
| `GET /requests/{requestId}/export` | identidad reciente | 200 reporte, descarga |

"Identidad reciente" es una confirmación de identidad de esta sesión en los últimos cinco minutos (`403 REAUTHENTICATION_REQUIRED`). Verificar identidad, enviar mensajes y ampliar plazos no la exigen. El autor es siempre el administrador de la sesión.

## Escrituras

Cada escritura entra por `AdminWriteExecutor`: reclama la clave, bloquea el expediente (`FOR UPDATE`), compara la versión (`412` si cambió, `428` sin `If-Match`) y decide sobre la fila bloqueada; los eventos de auditoría, el cambio y la clave se confirman juntos o ninguno. Una repetición con la misma clave devuelve la respuesta guardada; con otro cuerpo, `409 IDEMPOTENCY_KEY_REUSED`. Las que cambian el expediente suben su `version`.

El motivo que queda en la auditoría de un mensaje es fijo: el texto del mensaje es privado y no se copia.

### Estados

`RECIBIDA` y `VERIFICANDO_IDENTIDAD` → (verificación `VERIFICADA`) `EN_REVISION` → (resolución) `RESUELTA` → (ejecución) `EN_EJECUCION` o `COMPLETADA`.

- **Verificación**: solo desde `RECIBIDA` o `VERIFICANDO_IDENTIDAD`. `VERIFICADA` marca la identidad y pasa a `EN_REVISION`; `REQUIERE_EVIDENCIA` y `NO_ACREDITADA` dejan el expediente en `VERIFICANDO_IDENTIDAD` y no marcan nada. Solo se vinculan adjuntos que pertenecen al expediente (`422 EVIDENCE_NOT_OF_REQUEST`).
- **Mensaje**: cualquier estado salvo `COMPLETADA`. Registra la comunicación y encola su aviso por correo en la misma transacción (ver «Avisos por correo»).
- **Ampliación**: una por fase. `RESPUESTA` mientras el expediente no está resuelto, suma 20 días al plazo vigente; `EJECUCION` con el expediente `RESUELTA` o `EN_EJECUCION`, suma 15 días. El plazo se calcula desde el vencimiento anterior, no desde hoy, y solo si aún no venció (no es retroactiva): `409` en otro caso. Se conserva el vencimiento anterior. También encola su aviso.
- **Resolución**: `IMPROCEDENTE` se puede dictar sin identidad acreditada; `PROCEDENTE` y `PARCIAL` exigen `EN_REVISION` con identidad verificada (`403 IDENTITY_NOT_VERIFIED` si el expediente aún no la tiene). Las rectificaciones aprobadas deben ser exactamente las solicitadas (procedente) o un subconjunto no vacío (parcial); solo `NOMBRE`, `APELLIDOS` y `FECHA_NACIMIENTO`, y la fecha debe corresponder a una persona mayor de edad. Las finalidades deben ser de las solicitadas y solo aplican a oposición y revocación, donde una resolución efectiva exige al menos una. Un bloqueo exige fecha futura de hasta 180 días y los datos mínimos conservados, o ninguno de los dos. Los errores de regla se devuelven como `422` con `errors[].path` y `code`.
- **Ejecución** (`RESUELTA`, o `EN_EJECUCION` para liberar un bloqueo vencido o reemitir un token de correo vencido): exige identidad acreditada e identidad reciente de la sesión. Registra la constancia de notificación con el `motivo`, fija `limite_ejecucion_en` a 15 días y aplica la acción del tipo: rectificación de datos de perfil (actualiza la cuenta), oposición y revocación (restricciones por finalidad y revocación de sesiones), acceso (cierra el caso; el `motivo` deja constancia de la entrega) y cancelación (solo encola, ver más abajo). Responde `202` con la ejecución.
- **Bloqueo justificado**: la resolución puede traer `bloqueoHasta`. Mientras esté vigente, el paso `BLOQUEO_JUSTIFICADO` queda `BLOQUEADO` con su vencimiento, la ejecución sigue `EN_PROCESO` y el expediente `EN_EJECUCION`; no se marca como hecho ningún paso pendiente. Al vencer, ejecutar de nuevo cierra el expediente. El bloqueo sigue protegiendo archivos y borrado por las consultas de retención. Si se ejecuta con el bloqueo vigente y nada que liberar, `409`.
- **Cierre de improcedentes**: ejecutar un expediente `RESUELTA` con resolución `IMPROCEDENTE` registra la constancia de notificación del `motivo` y lo cierra con `200` y el expediente. No exige identidad del titular (no revela nada), sí identidad reciente del administrador, y no inventa entrega ni efecto.
- **Cancelación**: la API solo encola el borrado mediante `criterika.encolar_eliminacion_cuenta(solicitud)` (migración 0012), `SECURITY DEFINER`, propietaria `criterika_owner`, `search_path` fijo, `EXECUTE` solo para `criterika_app`. Valida contexto de administrador, motivo, caso, identidad, resolución procedente o parcial sin bloqueo vigente, retención, cuenta en `CANCELACION_EN_PROCESO` y sin sesiones vivas; la repetición devuelve el mismo trabajo. La API no recibe privilegios sobre `control_sql.trabajos_eliminacion`; el borrado físico lo ejecuta el operador.
- **Rectificación de correo**: la resolución puede aprobar `CORREO`, pero ejecutar no cambia la cuenta. Emite un token de un solo uso (10 minutos) al nuevo correo y deja el paso `DATOS_OPERATIVOS` en `EN_PROCESO` esperando. `POST /api/v1/privacy/email-confirmations` (público, token único) aplica el cambio en una transacción: bloquea el desafío, comprueba vigencia y unicidad del destino, actualiza la cuenta, revoca sesiones, anula recuperaciones pendientes, registra auditoría con `criterika.registrar_confirmacion_correo` (migración 0013) y cierra el caso. La confirmación es un hecho durable del expediente (`correoConfirmado` en la evidencia del paso `DATOS_OPERATIVOS`, escrito en la transacción que aplica el cambio); no se deduce de la cuenta, que otro expediente puede cambiar, ni del token. Mientras no esté registrada, el caso no se cierra (ni al vencer un bloqueo) aunque la retención haya borrado el desafío vencido; ejecutar de nuevo reemite el token. La vigencia se vuelve a comprobar con reloj nuevo tras cada espera de bloqueo (desafío y cuenta); un token vencido en esa espera da `401` sin cambios ni consumo. Un token incorrecto suma fallos y no se consume; si el destino lo ocupa otra cuenta, `409` sin consumir. Ejecutar de nuevo con el token vencido emite otro y anula el anterior; con el token vigente, `409`. Un fallo de auditoría deshace todo.


## Exportación

Solo solicitudes de `ACCESO` con resolución procedente o parcial, identidad acreditada y titular asociado (`409` si no es de acceso o no está resuelta; `403 IDENTITY_NOT_VERIFIED` si falta la identidad; `404` si no existe). Antes de leer nada se registra el acceso con `registrar_acceso_datos_personales`, que guarda al titular y la solicitud como referencia y ningún dato del perfil; si la lectura falla después, el acceso queda registrado igualmente. El reporte (`PersonalDataExport 1.0`) se arma con la exportación del operador y se entrega directamente: no se guarda ni genera URL. Lleva `Cache-Control: no-store` y `Content-Disposition: attachment; filename="criterika-datos-AAAA-MM-DD.json"`. Los binarios privados (avatar, adjuntos) se leen del almacenamiento con `PRIVACY_S3_BUCKET`, `AWS_REGION` y `PRIVACY_S3_PREFIX`; sin esa configuración, un titular que tenga binarios no puede exportarse (`503`).

## Avisos por correo

Mensajes, ampliaciones y resoluciones encolan una fila en `control_sql.avisos_privacidad` (migración 0014) en la misma transacción de la actuación, una por `(tipo, referencia)`: una repetición no crea otro aviso. El cuerpo viaja sellado y no incluye el texto del mensaje, el motivo de la ampliación ni secretos; solo el folio, el tipo y el resultado o el nuevo plazo. Se distinguen cuatro hechos:

1. Registro interno de la actuación (comunicación, ampliación, resolución).
2. Tarea de envío: `PENDIENTE`, o `ERROR` con `intentos`, `reintentar_en` y `codigo_error` (`PROVEEDOR_NO_DISPONIBLE`, `AGOTADO`, `MENSAJE_NO_RECUPERABLE`).
3. Aceptación por el servidor SMTP: `ENVIADO` con `aceptado_smtp_en`. Es lo único que el sistema comprueba.
4. Recepción por el titular: ninguna columna la afirma.

`PrivacyNoticeWorker` envía después de la confirmación, y bajo el bloqueo de cada aviso vuelve a comprobar estado, intentos (menos de 10) y reintento diferido con la hora actual: un candidato leído antes y ya fallado por otro worker se omite sin llamar al proveedor, con retroceso diferido y la identificación de la tarea como clave de idempotencia del proveedor. Una respuesta perdida deja el aviso en `ERROR` y se reintenta con la misma clave; un proveedor que no deduplique puede entregar el mensaje dos veces. A los 10 intentos queda `AGOTADO`. El expediente administrativo expone `avisos` con tipo, estado, intentos y fechas, sin destinatario ni contenido.

## Lo que esta API no hace

1. **Flujo del operador y `correo`**: `privacy-cli` sigue rechazando la rectificación de `CORREO` (`INVALID_RECTIFICATION`); esa vía solo existe por HTTP. Ambas comparten el cierre (`completeCase`) y el servicio `EmailRectification`.
2. **Recepción real del correo**: ninguna prueba envía por un proveedor real; solo se comprueban la cola, los reintentos y la aceptación simulada. La recepción se verifica con José en un entorno con SMTP.
3. **Avisos en el flujo del operador**: las actuaciones de `privacy-cli` no encolan avisos.
4. **`completadaEn`**: el expediente no guarda su fecha de cierre; se deriva de `expira_informacion_personal_en` menos 30 días, que se fija al completar.
5. **Plazos**: se cuentan en días naturales; no hay calendario de días hábiles configurado.
6. **Migraciones 0012, 0013 y 0014**: probadas solo en bases locales desechables; falta aplicarlas y revisarlas en RDS (decisión de quien opera AWS).

## Pruebas

- `src/modules/privacy/admin-privacy-request.spec.ts`: forma y rangos de cada cuerpo y de la consulta.
- `test/admin-privacy-postgres.e2e-spec.ts` (`ADMIN_PRIVACY_HTTP_TEST=1`, PostgreSQL local desechable, requiere migración 0014; 83 pruebas): las nueve operaciones con la aplicación real, versión, idempotencia, identidad reciente, resoluciones simultáneas, fallo de auditoría y constancia de acceso, bloqueos, cancelación con roles SQL separados, cierre de improcedentes, rectificación de correo (destino ocupado, token incorrecto, usado o vencido, espera que cruza el vencimiento, respuesta perdida, concurrencia, auditoría que falla) y avisos por correo.
- `src/infrastructure/registration/privacy-notice-worker.spec.ts`, `security-mail-protection.spec.ts`, `security-mail-worker.spec.ts`: sellado, texto de los avisos y token de correo.
- `database/tests/ejecucion-privacidad.integration.ts`: regresión del flujo del operador con bloqueo que vence.
