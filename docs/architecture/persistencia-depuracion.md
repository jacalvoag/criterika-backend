# Depuración de datos temporales

Entrega de persistencia de José sobre develop después de PR #45. Rama `feat/jose-depuracion-temporales`. Este documento fija el alcance, la elegibilidad por tabla y las decisiones abiertas antes de implementar. No habilita rutas, no modifica la migración `0001` y no ejecuta borrados.

## Alcance de la primera entrega

Se implementa únicamente la depuración de datos temporales cuyo criterio ya consta en el esquema o en los textos legales vigentes del equipo:

- `desafios_verificacion` de las finalidades `REGISTRO`, `LOGIN_ADMIN` y `RECUPERACION`.
- `registros_pendientes` vencidos, junto con sus desafíos.

Quedan fuera hasta tener política aprobada: `controles_idempotencia`, sesiones, adjuntos de privacidad, auditoría, aceptaciones con IP, `controles_eliminacion`, desafíos `ENTRADA_ARCO` y `RECTIFICACION_CORREO`, `INACTIVIDAD`, `ELIMINACIONES` e `INTENTOS`.

## Conceptos que no deben confundirse

| Operación            | Efecto                                                                               |
| -------------------- | ------------------------------------------------------------------------------------ |
| Vencimiento          | `expira_en` ya pasó; el dato deja de ser utilizable. No borra nada.                  |
| Invalidación         | El valor se usó o se agotaron los intentos. Tampoco borra nada.                      |
| Limpieza del cifrado | Pone a `NULL` el mensaje o la respuesta cifrada. Ya existe en correo e idempotencia. |
| Eliminación física   | Borra la fila. Es el trabajo de este bloque.                                         |

Vencer o limpiar un valor cifrado no acredita su depuración integral. `DEPURACION` solo puede figurar como `OK` cuando se completa el alcance definido, no cuando se vacía un lote o una tabla.

## Matriz por tabla

| Tabla                                     | Plazo que consta                                                                                                                                                                        | Dependencias de borrado                                                                                                                                                                              | Estado en esta entrega                                                                                                                                                                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desafios_verificacion`                   | Valores invalidados (usados o vencidos): eliminar como máximo 24 horas después (aviso de privacidad rc2).                                                                               | Hijas: otros desafíos como padre (`RESTRICT`); hoy ningún código asigna `desafio_padre_id`. Padres: `cuentas`, `solicitudes_privacidad` y `registros_pendientes`, todos `RESTRICT` desde esta tabla. | Incluida para `REGISTRO`, `LOGIN_ADMIN` y `RECUPERACION`. Los de ARCO dependen de flujos de privacidad aún no implementados.                                                                                                                    |
| `registros_pendientes`                    | `CHECK`: `expira_en <= creado_en + 24 horas`, sin extensión por reenvío. Conserva nombre, fecha de nacimiento, hash de contraseña e IP. Momento exacto de purga posterior: no decidido. | La referencian los desafíos (`RESTRICT`). Referencia a `cuentas` y a versiones legales.                                                                                                              | Incluida: se eliminan los vencidos (confirmados o no) y sus desafíos. Un registro confirmado se conserva hasta su vencimiento para no romper la repetición idempotente de la confirmación.                                                      |
| `controles_idempotencia`                  | `CHECK`: `expira_en <= creado_en + 24 horas`; respuestas con tokens, cinco minutos.                                                                                                     | Referencia a `sesiones` y `cuentas` (`RESTRICT`).                                                                                                                                                    | Fuera. El código conserva la fila vencida a propósito como marca: si se borrara, una clave antigua parecería nueva y podría repetir el efecto (registro o sesión duplicados). Solo se limpia el cifrado, y eso ya lo hace el trabajador actual. |
| `sesiones`                                | Vigencia: 30 días u ocho horas según rol. Plazo de conservación posterior: no decidido.                                                                                                 | Referenciada por idempotencia (`RESTRICT`).                                                                                                                                                          | Fuera. Requiere decisión.                                                                                                                                                                                                                       |
| `adjuntos_privacidad`                     | Comentario del esquema: máximo 30 días tras el cierre, salvo bloqueo fundado.                                                                                                           | `RESTRICT` hacia `archivos` y `solicitudes_privacidad`; `verificacion_adjuntos` los referencia. Borrar la referencia SQL no elimina el archivo físico.                                               | Fuera.                                                                                                                                                                                                                                          |
| `eventos_auditoria` y `auditoria_sujetos` | `CHECK`: máximo 180 días; el generador usa 179. Tratamiento posterior: no decidido.                                                                                                     | `RESTRICT` hacia `cuentas`; sujetos en cascada desde el evento. `criterika_app` no puede modificarlas.                                                                                               | Fuera. 179 días no es una política legal uniforme.                                                                                                                                                                                              |
| `controles_eliminacion`                   | Comentario del esquema: 60 días, sin reiniciar al restaurar.                                                                                                                            | `criterika_app` no puede modificarla.                                                                                                                                                                | Fuera. No es un dato temporal ordinario: sirve para excluir datos tras una restauración.                                                                                                                                                        |
| Aceptaciones con IP                       | Plazo específico: no decidido.                                                                                                                                                          | Protección histórica; mantenimiento tiene excepción.                                                                                                                                                 | Fuera.                                                                                                                                                                                                                                          |

## Estado de la tarea `DEPURACION`

`criterika.estados_tareas` ya existe con cinco filas fijas y los campos `ultima_ejecucion_en`, `ultimo_exito_en`, `estado` (`OK`, `PENDIENTE`, `ERROR`), `pendientes` y `codigo_error`. Hoy no hay escritura desde ningún trabajador. Reglas propuestas:

- `PENDIENTE` mientras quede trabajo en el alcance definido o la ejecución esté incompleta.
- `ERROR` ante un fallo, con un código sanitizado y sin datos privados.
- `ultimo_exito_en` avanza únicamente al completar el alcance definido, no por un lote correcto ni por una tabla vacía.
- Semántica exacta de `pendientes` y recuperación tras una caída: se fija al implementar.

## Ejecución y permisos

- Proceso separado del trabajador de correo, con su propio login perteneciente al grupo `criterika_maintenance` y contexto `MANTENIMIENTO`. `criterika_app` y `criterika_maintenance` son grupos técnicos, no logins.
- La API conserva su credencial limitada. El login de mantenimiento real aún no está acreditado en RDS.
- Un contexto `MANTENIMIENTO` no sustituye los permisos SQL.
- No se desactivan triggers ni restricciones para facilitar la purga.

## Concurrencia y lotes

- Referencias existentes: respuestas idempotentes con `FOR UPDATE SKIP LOCKED` y correo con bloqueo consultivo por registro.
- El trabajador actual usa lotes de 20 (configurable entre 1 y 100) cada cinco segundos. Esos valores no se trasladan automáticamente al depurador.
- Propuesta: exclusión de coordinador por tarea y transacciones breves por lote.
- `SKIP LOCKED` puede devolver cero filas aunque queden pendientes bloqueadas, por lo que cero no implica terminado.
- No se repite a ciegas una transacción con confirmación de `COMMIT` incierta.

## Relación con el trabajador de correo

`PostgresRegistrationMailRepository` limpia el mensaje cifrado al enviar y al detectar un desafío usado o vencido, pero no elimina desafíos ni registros pendientes. La depuración va en un repositorio propio, sin mezclarla con la entrega SMTP, y reevalúa la elegibilidad bajo el mismo bloqueo por registro que usa el trabajador.

## Decisiones abiertas

- Plazo de conservación posterior al vencimiento de sesiones y de registros pendientes. La primera entrega usa un margen configurable, nunca superior a las 24 horas que fija el aviso, y no lo presenta como política legal.
- Conservación de las marcas de `controles_idempotencia`: contienen hashes y referencias a cuenta y sesión. Podarlas exige antes un mecanismo que impida repetir efectos.
- Plazo de las aceptaciones con IP.
- Tratamiento de las filas de auditoría a 179 días: borrar, disociar o conservar bajo bloqueo, y mecanismo general de bloqueo legal.
- Tamaño de lote, reintentos y espera del nuevo depurador.
- Si hace falta una migración posterior (índices por `expira_en` en registros pendientes, auditoría y adjuntos; bloqueos legales).
- Acuerdo detallado con Uzzi (sesiones, privacidad) y Rafael (intentos) antes de automatizar `INTENTOS` o eliminar cuentas.
