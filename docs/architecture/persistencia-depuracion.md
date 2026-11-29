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

| Tabla                                     | Plazo que consta                                                                                                                                                                        | Dependencias de borrado                                                                                                                                                                              | Estado en esta entrega                                                                                                                                                                           |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `desafios_verificacion`                   | Valores invalidados (usados o vencidos): eliminar como máximo 24 horas después (aviso de privacidad rc2).                                                                               | Hijas: otros desafíos como padre (`RESTRICT`); hoy ningún código asigna `desafio_padre_id`. Padres: `cuentas`, `solicitudes_privacidad` y `registros_pendientes`, todos `RESTRICT` desde esta tabla. | Incluida para `REGISTRO`, `LOGIN_ADMIN` y `RECUPERACION`. Los de ARCO dependen de flujos de privacidad aún no implementados.                                                                     |
| `registros_pendientes`                    | `CHECK`: `expira_en <= creado_en + 24 horas`, sin extensión por reenvío. Conserva nombre, fecha de nacimiento, hash de contraseña e IP. Momento exacto de purga posterior: no decidido. | La referencian los desafíos (`RESTRICT`). Referencia a `cuentas` y a versiones legales.                                                                                                              | Incluida: se eliminan los vencidos (confirmados o no) y sus desafíos. Un registro confirmado se conserva hasta su vencimiento para no romper la repetición idempotente de la confirmación.       |
| `controles_idempotencia`                  | `CHECK`: `expira_en <= creado_en + 24 horas`; respuestas con tokens, cinco minutos.                                                                                                     | Referencia a `sesiones` y `cuentas` (`RESTRICT`).                                                                                                                                                    | Filas vencidas: se retiran a una marca mínima sin FK (migración 0004, sección Idempotencia). Ámbito autenticado: marca de 30 días. Ámbito público: marca sin purga automática. Sigue sin cubrir. |
| `sesiones`                                | Vigencia: 30 días u ocho horas según rol. Conservación posterior: 30 días, decidida por José y Codex el 2026-11-28 (no es un plazo legal).                                              | Referenciada por idempotencia (`RESTRICT`).                                                                                                                                                          | Incluida (`feat/jose-depuracion-sesiones`). Las referenciadas por una marca de idempotencia no se borran y se informan como bloqueadas.                                                          |
| `adjuntos_privacidad`                     | Comentario del esquema: máximo 30 días tras el cierre, salvo bloqueo fundado.                                                                                                           | `RESTRICT` hacia `archivos` y `solicitudes_privacidad`; `verificacion_adjuntos` los referencia. Borrar la referencia SQL no elimina el archivo físico.                                               | Contrato de borrado de archivos implementado (sección siguiente). Sin almacenamiento ni disparador por plazo: sigue sin cubrir.                                                                  |
| `eventos_auditoria` y `auditoria_sujetos` | `CHECK`: máximo 180 días; el generador usa 179. Tratamiento posterior: no decidido.                                                                                                     | `RESTRICT` hacia `cuentas`; sujetos en cascada desde el evento. `criterika_app` no puede modificarlas.                                                                                               | Fuera. 179 días no es una política legal uniforme.                                                                                                                                               |
| `controles_eliminacion`                   | Comentario del esquema: 60 días, sin reiniciar al restaurar.                                                                                                                            | `criterika_app` no puede modificarla.                                                                                                                                                                | Fuera. No es un dato temporal ordinario: sirve para excluir datos tras una restauración.                                                                                                         |
| Aceptaciones con IP                       | Plazo específico: no decidido.                                                                                                                                                          | Protección histórica; mantenimiento tiene excepción.                                                                                                                                                 | Fuera.                                                                                                                                                                                           |

## Estado de la tarea `DEPURACION`

Decisión tomada el 2026-11-28 por José y Codex: se conserva una fila por tarea, reutilizando las cinco existentes de `criterika.estados_tareas`, sin migración. El comando `maintenance:purge` escribe únicamente `DEPURACION` al final de cada ciclo, en su propia transacción de mantenimiento (`evaluateDepuracion`, `PostgresTaskStatusRepository`).

| Estado      | Cuándo                                                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ERROR`     | Alguna categoría falló. `codigo_error` guarda el primer código sanitizado; se limpia en la siguiente ejecución.                                      |
| `PENDIENTE` | No hubo fallo pero el ciclo fue parcial, hay sesiones bloqueadas o registros omitidos, o queda alguna categoría sin cubrir (`UNCOVERED_CATEGORIES`). |
| `OK`        | Ejecución integral: sin fallos, sin corte, sin bloqueos y con `UNCOVERED_CATEGORIES` vacía.                                                          |

- `ultimo_exito_en` solo avanza con `OK`; un `PENDIENTE` o `ERROR` posterior lo conserva.
- `pendientes` es un conteo agregado sin datos personales: sesiones bloqueadas por idempotencia más registros omitidos por bloqueo.
- Hoy `UNCOVERED_CATEGORIES` contiene idempotencia, aceptaciones con IP, auditoría, adjuntos, `controles_eliminacion` y desafíos ARCO. Por eso `DEPURACION` permanece `PENDIENTE` y `ultimo_exito_en` queda vacío. Una entrada solo se retira en el cambio que efectivamente depura esa categoría.
- Si no se puede registrar el estado, el ciclo lo informa con `PURGE_STATUS_FAILED` sin ocultar su resultado.
- Una fila ausente es un error de invariantes: el repositorio no crea filas.
- Si más adelante hace falta detalle persistente por categoría, requiere una migración complementaria justificada.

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

## Operación del comando `maintenance:purge`

Implementado en `src/run-purge-worker.ts`. Compilar con `npm run build` y ejecutar `npm run maintenance:purge` (bucle continuo) o `npm run maintenance:purge -- --once` (un ciclo, código de salida 1 si alguna categoría falló, para un programador externo). No arranca con la API ni con el trabajador de correo.

| Variable                                         | Predeterminado | Intervalo admitido            |
| ------------------------------------------------ | -------------- | ----------------------------- |
| `MAINTENANCE_DB_USER`, `MAINTENANCE_DB_PASSWORD` | sin valor      | Obligatorias; login propio.   |
| `PURGE_BATCH`                                    | `100`          | `1`–`500` filas por lote.     |
| `PURGE_INTERVAL_MS`                              | `60000`        | `5000`–`3600000` ms.          |
| `PURGE_REGISTRATION_GRACE_MS`                    | `600000`       | `60000`–`43200000` ms (12 h). |
| `PURGE_CHALLENGE_GRACE_MS`                       | `3600000`      | `60000`–`43200000` ms (12 h). |
| `PURGE_SESSION_RETENTION_MS`                     | `2592000000`   | 1–365 días en ms.             |
| `PURGE_IDEMPOTENCY_MARK_RETENTION_MS`            | `2592000000`   | 1 hora–30 días en ms.         |

- Destino, TLS y CA salen de `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_TLS_MODE` y `DB_CA_FILE`. El login de mantenimiento debe ser distinto de `DB_USER`.
- Al arrancar verifica que el login pertenezca a `criterika_maintenance`; si no, termina con `MAINTENANCE_ROLE_REQUIRED` sin ejecutar nada.
- Cada ciclo procesa hasta 20 lotes por categoría (registros, desafíos, sesiones y respuestas idempotentes) en transacciones separadas; si queda trabajo informa `partial: true` y el siguiente ciclo continúa.
- Una categoría que falla no impide la otra. La salida solo contiene conteos y códigos (`PURGE_REGISTRATIONS_FAILED`, `PURGE_CHALLENGES_FAILED`), nunca mensajes del controlador ni datos de filas.
- Los márgenes (10 min para registros pendientes, 1 h para desafíos) son valores operativos propuestos, no una política legal decidida. El tope de 12 h queda por debajo de las 24 h del aviso.
- Escribe `DEPURACION` en `estados_tareas` con las reglas de la sección anterior; las demás tareas no se tocan.
- Un cierre por SIGINT/SIGTERM impide iniciar otro lote; el lote en curso termina.

## Borrado de archivos (contrato, sin almacenamiento)

Decisión tomada el 2026-11-28 por José y Codex. El almacenamiento físico no está definido, por lo que esta entrega fija el contrato y no lo conecta a ningún proceso.

- `ObjectStorage.delete(clave)` es el único puerto hacia el almacenamiento. Debe ser idempotente: una clave ya inexistente devuelve `ABSENT`; cualquier otro fallo rechaza.
- Dos fases sobre `archivos.estado`: `REGISTRADO|ACTIVO` → `PENDIENTE_BORRADO` (con `eliminar_despues_de`) → `BORRADO`. `BORRADO` se escribe solo después de que el almacenamiento confirme. La fila de `archivos` se conserva porque otras tablas la referencian con `RESTRICT`.
- Recuperable: si el almacenamiento falla, el archivo sigue `PENDIENTE_BORRADO` y se reintenta; si la marca falla tras borrar el binario, el siguiente ciclo recibe `ABSENT` y marca. El almacenamiento nunca se llama dentro de una transacción de base de datos.
- Un archivo que falla no bloquea a los demás: se excluye del resto del ciclo.
- Alcance: solo `EVIDENCIA_PRIVACIDAD`. Los demás usos los referencian cartas, etapas y avatares y necesitan su propia regla.
- `FileDeletionService` no está conectado al comando `maintenance:purge` ni se programa por `adjuntos_privacidad.expira_en`: falta el almacenamiento y la regla que fija ese vencimiento. `ADJUNTOS` sigue en `UNCOVERED_CATEGORIES`.
- Respeta el bloqueo fundado existente (ver la sección siguiente): un archivo retenido no se entrega al almacenamiento y se informa en `held`.
- Limitación: la fila `BORRADO` conserva `clave_objeto`, `sha256`, tipo y tamaño. Se desconoce si eso es aceptable; queda como decisión pendiente.

## Bloqueo fundado

Decisión tomada el 2026-11-28 por José y Codex. Un bloqueo debe identificar fundamento, alcance, vencimiento y responsable; una bandera indefinida no basta.

**Lo que ya existe y se reutiliza (sin migración).** `resoluciones_privacidad` es el bloqueo del dominio de privacidad:

| Requisito   | Dónde consta                                                                                                            |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| Fundamento  | `fundamento` (obligatorio).                                                                                             |
| Alcance     | La solicitud (`solicitud_id`, única por resolución), sus adjuntos y `datos_conservados` (categorías, sin copiar datos). |
| Vencimiento | `bloqueo_hasta`; nulo significa que no hay bloqueo.                                                                     |
| Responsable | La fila es inmutable (`proteger_historico`) y `auditar_cambio` registra al administrador autor en `eventos_auditoria`.  |

El borrado de archivos aplica esta regla: `listDue` excluye todo archivo adjunto a una solicitud cuya resolución tenga `bloqueo_hasta` posterior al instante de borrado. Se evalúa al borrar, no al programar, de modo que un bloqueo creado después sigue protegiendo el archivo. Un bloqueo vencido o sin vencimiento no retiene.

**Lo que no cubre.** No existe bloqueo para auditoría ni para aceptaciones con IP; se diseña aquí sin activar ningún borrado de esas categorías:

- `eventos_auditoria.expira_en` es obligatorio y está limitado por `CHECK` a 180 días desde `ocurrido_en`. La fila no se puede prolongar sin cambiar esa regla, y `criterika_app` no puede modificarla. Por eso un bloqueo sobre auditoría es una excepción a la política de 180 días, no un campo más; requiere decisión legal previa (D4).
- Si esa política lo acepta, el diseño mínimo es una tabla `bloqueos_conservacion` en una migración `0002` con: alcance tipado (tipo y referencia, nunca texto libre), `fundamento` obligatorio, `vigente_hasta` obligatorio y acotado, `responsable_id` de un administrador, `creado_en`, y filas inmutables y auditadas. La depuración consultaría la tabla antes de borrar, igual que hoy consulta la resolución. Un bloqueo no se prorroga editándolo: se crea otro con su propio fundamento.
- No se crea esa tabla ahora: sin política aprobada sería un mecanismo sin uso y ampliaría una migración compartida y dos instaladores (`aplicar.py` y `aplicar.sql`).
- Las aceptaciones con IP (D3) tampoco tienen plazo decidido; el mismo diseño aplica si se opta por conservarlas bajo bloqueo.

## Idempotencia

Decisión tomada el 2026-11-28 (José): una intención reconocida como vencida se rechaza; nunca se convierte en una operación nueva. No hay una decisión previa que justifique lo contrario.

- **Corrección del almacén autenticado** (`IdempotencyStore.claim`). Antes borraba la marca vencida y registraba otra con la misma clave, de modo que un reintento tardío podía repetir una compra, una recompensa o un intento. Ahora devuelve `EXPIRED`, elimina solo `respuesta_cifrada` y conserva la fila, igual que el almacén público de registro. Un cuerpo distinto sigue siendo `MISMATCH`, y la frontera exacta de 24 horas ya cuenta como vencida.
- **Contrato para los llamadores.** `EXPIRED` no debe ejecutar el efecto; debe traducirse a un conflicto de estado como en registro (`409 STATE_CONFLICT`). El cliente debe enviar una clave nueva. Hoy el almacén no tiene llamadores de producción, por lo que el cambio no altera ninguna ruta activa.
- **Depuración de respuestas.** `maintenance:purge` limpia `respuesta_cifrada` de toda marca vencida, de cualquier ruta (`PostgresIdempotencyRetentionRepository`), contabilizada como `responses`. Antes, las respuestas del almacén autenticado solo se limpiaban si alguien reutilizaba la clave. El trabajador de registro conserva su limpieza propia; ambas son idempotentes y no se estorban (`SKIP LOCKED`).
- **Marcas (migración 0004).** `maintenance:purge` retira cada fila vencida de `controles_idempotencia` y la sustituye, en una sola sentencia, por una marca en `marcas_idempotencia_vencida` (`marca_hash`, `huella_solicitud`, `sujeto_hash`, `publica`, fechas). La marca no tiene claves foráneas, así que ya no impide eliminar sesiones ni cuentas, y la fila retirada pierde la respuesta cifrada y las referencias a cuenta y sesión. Ambos almacenes consultan la marca después de insertar una clave nueva: si la purga la retiró entre la lectura y el insert, el resultado es `EXPIRED` (misma solicitud) o `MISMATCH`, nunca `NEW`. La carrera se prueba en los dos órdenes, sincronizada con `pg_blocking_pids`.
- **Ámbito autenticado (`publica = false`).** El ámbito incluye la sesión, que no puede presentar la clave después de su vencimiento absoluto (jugador 30 días, administrador 8 horas; `session-lifetimes.ts`, fuente única). La marca se conserva desde el retiro por `PURGE_IDEMPOTENCY_MARK_RETENTION_MS`, que no puede ser menor que la vida máxima de sesión ni mayor que 30 días (`CHECK`). Hoy el rango es exactamente 30 días. La regla se valida en el repositorio y en la configuración; si la vida de sesión supera el tope de la tabla, el arranque falla en lugar de debilitar la protección. No confundir con los 30 días que las sesiones se conservan después de quedar inactivas.
- **Ámbito público (`publica = true`): contención, no cierre.** El almacén público (registro, login, refresh, recuperación y desafíos administrativos) deriva su ámbito de la clave y la ruta, no de una sesión, y ningún vencimiento verificable impide que una clave antigua se reintente. Por eso su marca tiene `conservar_hasta` NULL y la purga automática no la elimina; solo se suprime al cancelar la cuenta cuando tiene `sujeto_hash`. Esto no es un cumplimiento de retención finita: la conservación pública sigue pendiente de un mecanismo que mantenga la protección sin cambiar el formato de las claves de los clientes actuales (la decisión 0003 sitúa ese mecanismo en el protocolo con UUIDv7 y su transición). Las filas existentes bajo `/api/v1/auth/` se clasifican como públicas al migrar (lado conservador).
- **Naturaleza de la marca.** No es un dato anónimo: `marca_hash` y `huella_solicitud` derivan del ámbito y permiten relacionarla con una persona. `sujeto_hash` (sha256 del identificador de cuenta) existe solo para suprimirla al cancelar la cuenta (`deleteMarksOfAccount`, utilidad disponible que aún no acredita la cancelación del bloque B). La política de 30 días es técnica y configurable, no un plazo legal.
- **Estado.** `IDEMPOTENCIA` sigue en `UNCOVERED_CATEGORIES` hasta que exista y se pruebe la retención finita del ámbito público.
- **Alcance de la clave.** El ámbito de la marca incluye cuenta y sesión (`ambito_hash`), de modo que una clave no cruza sesión, recurso ni jugador.

## Sesiones

Decisión tomada el 2026-11-28 por José y Codex; no es un acuerdo previo con Uzzi ni una obligación legal.

- Conservación: 30 días después de que la sesión queda inactiva. El inicio es la primera fecha entre `expira_en` y `revocada_en`; no se reinicia por uso posterior (`PURGE_SESSION_RETENTION_MS`, de 1 a 365 días).
- Una sesión activa nunca es elegible.
- Una sesión ausente se rechaza: `findActive` y `findRefreshCandidate` devuelven `null`, de modo que no hay reactivación ni efectos nuevos. Probado contra PostgreSQL.
- Desde la migración 0004 el ciclo retira antes las claves vencidas, así que la referencia `RESTRICT` ya no retiene sesiones inactivas. `sessionsBlocked` se conserva como guarda: debe ser cero y, si no lo es, la retención de sesiones no está cumplida.
- Un refresh con el verificador de una sesión eliminada deja de clasificarse como reutilización; esa clasificación se pierde a los 30 días, cuando la sesión ya no podía revivirse.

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
