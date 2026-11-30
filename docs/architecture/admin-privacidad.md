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
- **Mensaje**: cualquier estado salvo `COMPLETADA`. Registra la comunicación; no envía correo (ver límites).
- **Ampliación**: una por fase. `RESPUESTA` mientras el expediente no está resuelto, suma 20 días al plazo vigente; `EJECUCION` con el expediente `RESUELTA` o `EN_EJECUCION`, suma 15 días. El plazo se calcula desde el vencimiento anterior, no desde hoy, y solo si aún no venció (no es retroactiva): `409` en otro caso. Se conserva el vencimiento anterior.
- **Resolución**: `IMPROCEDENTE` se puede dictar sin identidad acreditada; `PROCEDENTE` y `PARCIAL` exigen `EN_REVISION` con identidad verificada (`403 IDENTITY_NOT_VERIFIED` si el expediente aún no la tiene). Las rectificaciones aprobadas deben ser exactamente las solicitadas (procedente) o un subconjunto no vacío (parcial); solo `NOMBRE`, `APELLIDOS` y `FECHA_NACIMIENTO`, y la fecha debe corresponder a una persona mayor de edad. Las finalidades deben ser de las solicitadas y solo aplican a oposición y revocación, donde una resolución efectiva exige al menos una. Un bloqueo exige fecha futura de hasta 180 días y los datos mínimos conservados, o ninguno de los dos. Los errores de regla se devuelven como `422` con `errors[].path` y `code`.
- **Ejecución** (solo `RESUELTA`, resolución procedente o parcial, identidad acreditada): registra la constancia de notificación con el `motivo`, fija `limite_ejecucion_en` a 15 días y aplica la acción del tipo de solicitud: rectificación (actualiza la cuenta), oposición y revocación (restricciones por finalidad y revocación de sesiones) y acceso (cierra el caso; el `motivo` debe dejar constancia de la entrega). La ejecución y sus pasos usan las mismas funciones de cierre que el operador, así que ningún paso queda pendiente al marcarla completada.

## Exportación

Solo solicitudes de `ACCESO` con resolución procedente o parcial, identidad acreditada y titular asociado (`409` si no es de acceso o no está resuelta; `403 IDENTITY_NOT_VERIFIED` si falta la identidad; `404` si no existe). Antes de leer nada se registra el acceso con `registrar_acceso_datos_personales`, que guarda al titular y la solicitud como referencia y ningún dato del perfil; si la lectura falla después, el acceso queda registrado igualmente. El reporte (`PersonalDataExport 1.0`) se arma con la exportación del operador y se entrega directamente: no se guarda ni genera URL. Lleva `Cache-Control: no-store` y `Content-Disposition: attachment; filename="criterika-datos-AAAA-MM-DD.json"`. Los binarios privados (avatar, adjuntos) se leen del almacenamiento con `PRIVACY_S3_BUCKET`, `AWS_REGION` y `PRIVACY_S3_PREFIX`; sin esa configuración, un titular que tenga binarios no puede exportarse (`503`).

## Lo que esta API no hace

Estas diferencias con el contrato son deliberadas y están cubiertas por pruebas o requieren una decisión.

1. **Cancelación**: ejecutar una solicitud de cancelación devuelve `409 STATE_CONFLICT` sin cambios. La cola de eliminación (`control_sql.trabajos_eliminacion`) es privilegio exclusivo del rol de mantenimiento y el rol de la API no tiene acceso; la ejecuta el operador con `privacy-cli`. Habilitarla por HTTP exige una migración (función definidora que encole el trabajo) y es una decisión de quien aplica migraciones.
2. **Resolución improcedente**: el contrato solo habla de ejecutar resoluciones procedentes o parciales, así que un expediente improcedente queda en `RESUELTA`; el operador lo cierra con `privacy-cli`. Falta definir su cierre por HTTP.
3. **Corrección de correo**: `CORREO` se rechaza con `422`. Aplicarlo exige el flujo de confirmación del nuevo correo, que no está implementado.
4. **Avisos por correo**: mensajes, ampliaciones y notificación de resolución se registran, pero esta API no envía correo; `notificada_en` de mensajes y ampliaciones queda vacío.
5. **`completadaEn`**: el expediente no guarda su fecha de cierre; se deriva de `expira_informacion_personal_en` menos 30 días, que se fija al completar.
6. **Plazos**: se cuentan en días naturales, igual que al recibir la solicitud; no hay calendario de días hábiles configurado.

## Pruebas

- `src/modules/privacy/admin-privacy-request.spec.ts`: forma y rangos de cada cuerpo y de la consulta.
- `test/admin-privacy-postgres.e2e-spec.ts` (`ADMIN_PRIVACY_HTTP_TEST=1`, PostgreSQL local desechable): las nueve operaciones con la aplicación real, versión, idempotencia, identidad reciente, resoluciones simultáneas, fallo de auditoría y constancia de acceso.
