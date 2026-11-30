# Recuperación de contraseña, política de contraseña y evidencia de registro

Integra la persistencia de `docs/architecture/contrasenas-persistencia.md` con rutas públicas y envío de correo. Este documento recoge el contrato vigente de la rama `fix/jose-login-recuperacion`.

## Contrato

| Ruta | Cuerpo | Respuesta |
| --- | --- | --- |
| `POST /api/v1/auth/password-reset-requests` | `{correo}` | `202` con el acuse genérico, exista o no la cuenta |
| `POST /api/v1/auth/password-resets` | `{correo, codigo, nuevaContrasena}` | `204`; `401 CODE_INVALID` para cualquier código no válido; `422` si el formato o la contraseña no cumplen |

Ambas exigen `Idempotency-Key` (UUID), usan la idempotencia pública con recuperación de respuesta, tienen límite por IP (5 y 10 por minuto) y responden `no-store`. `codigo` son exactamente seis dígitos ASCII (`^[0-9]{6}$`), sin recorte ni truncamiento; `000042` es válido. El cuerpo antiguo `{token, nuevaContrasena}` se rechaza con `422` (objeto cerrado).

## Política de contraseña nueva

Una sola fuente: `src/modules/auth/password-policy.ts`. Entre 12 y 128 puntos de código Unicode, al menos una mayúscula (`\p{Lu}`), un número (`\p{N}`) y un carácter especial (ni letra, ni número, ni espacio; los espacios se permiten pero no cuentan). Sin recorte, normalización ni truncamiento; NUL se rechaza. Se aplica en registro, recuperación y cambio autenticado (`password-policy-flows.spec.ts` prueba la paridad). El inicio de sesión no la aplica: las contraseñas y sesiones históricas siguen siendo válidas. Hash Argon2id sin cambios.

## Protocolo del código de seis dígitos

Solicitud:

- Busca la cuenta por correo normalizado entre jugadores y, si no hay, entre administradores. Solo emite si está habilitada y con correo confirmado; en cualquier otro caso no hace nada y responde igual.
- El código sale de `crypto.randomInt(1_000_000)` rellenado con ceros. El desafío es `clase='CODIGO'`, `finalidad='RECUPERACION'`.
- Solo se guarda un verificador HMAC-SHA256 con dominio propio (`criterika:password-recovery-code:v1`), ligado al identificador del desafío, la cuenta y la finalidad; la clave está fuera de la base. El código viaja solo en el mensaje cifrado AES-GCM ligado al desafío y nunca se registra.
- Bajo el bloqueo de la cuenta: se rechaza si la última emisión tiene menos de 60 s o si la cuenta ya recibió 5 códigos en la última hora; si procede, se invalidan los desafíos de recuperación abiertos anteriores (a lo sumo uno activo por cuenta) y se inserta el nuevo con `reenvio_disponible_en = +60 s` y vigencia de 10 minutos.
- El mensaje queda `PENDIENTE` y lo envía el trabajador después del commit.

Confirmación:

- La contraseña se valida y se deriva con Argon2id antes de cualquier bloqueo; un formato o contraseña inválidos devuelven `422` sin consumir el desafío ni contar fallos.
- El correo normalizado delimita la cuenta y esta el desafío activo; el código no se busca globalmente.
- Bajo bloqueo de cuenta y de desafío (`FOR UPDATE`): se compara el verificador en tiempo constante. Un código incorrecto suma un fallo de forma atómica; el quinto cierra el desafío (`usado_en`, mensaje borrado). Los fallos se confirman con la transacción porque la respuesta `401` también se confirma.
- Con el código correcto se marca usado, se cambia el hash, se sube la versión, se revocan todas las sesiones, se borra la confirmación de identidad y se invalidan los demás desafíos de recuperación y, para un administrador, los códigos de acceso pendientes.
- Cuenta inexistente, deshabilitada, sin correo confirmado, sin desafío activo, código incorrecto, vencido, agotado, usado, reemplazado por un reenvío o de otra cuenta: misma respuesta `401 CODE_INVALID`.
- Una repetición con la misma clave y el mismo cuerpo recupera el `204`; la misma clave con otro cuerpo da `409 IDEMPOTENCY_KEY_REUSED`.

## Límites (fuente única: `password-recovery-limits.ts`)

| Límite | Valor |
| --- | --- |
| Vigencia del código | 10 minutos, un solo uso |
| Reenvío mínimo | 60 s por cuenta |
| Fallos por desafío | 5 |
| Emisiones por cuenta | 5 por hora móvil |
| Solicitudes por IP | 5 por minuto (solicitud) y 10 (confirmación) |

El límite por correo normalizado se aplica sobre la cuenta, no sobre el texto del correo, y vive en la base: un reenvío no reinicia los fallos de forma útil porque invalida el código anterior y las emisiones están acotadas, de modo que un atacante obtiene como máximo 5 x 5 = 25 intentos por hora y cuenta frente a 1.000.000 de códigos posibles. No se guarda el correo en un limitador aparte.

## Envío de correo

`SecurityMailWorker` procesa los desafíos `RECUPERACION` y `LOGIN_ADMIN` pendientes o con error (bloqueo asesor por cuenta, sin transacción abierta durante SMTP, borra el mensaje de lo ya usado o vencido). El mensaje de recuperación (`RECOVERY_CODE`) muestra el código de seis dígitos legible, la vigencia de 10 minutos y no contiene enlace. Los correos de registro y de acceso administrativo no cambian. Un mensaje no recuperable se marca con error sin detener los demás. `PASSWORD_RECOVERY_URL` ya no existe.

## Transición y despliegue

- Inventario de clientes: la app móvil (formulario de nueva contraseña con token/enlace) y la propia API. No hay otro cliente del contrato.
- Los enlaces emitidos antes del despliegue caducan a los 10 minutos y son `ENLACE_RECUPERACION`; el nuevo protocolo solo acepta `CODIGO`, así que no pueden usarse. Su mensaje pendiente de envío falla al abrirse (formato anterior) y se marca con error sin bloquear el resto. No se mantiene un DTO legado: con una vigencia de 10 minutos no compensa mantener dos protocolos.
- Orden de despliegue: publicar primero la app móvil nueva y el backend a la vez (despliegue coordinado). Un cliente antiguo contra el backend nuevo recibe `422` al confirmar y un correo con código que no sabe usar; un cliente nuevo contra el backend antiguo recibe `422`. Se recomienda ventana corta y avisar a quien tenga una recuperación abierta (debe pedir un código nuevo).
- Sin migración: el esquema ya admite `clase='CODIGO'`, `finalidad='RECUPERACION'`, `intentos_fallidos` 0..5 y `reenvio_disponible_en`; la búsqueda por cuenta usa `ix_desafios_verificacion_cuenta_id`.

## Evidencia legal del registro

El registro muestra exactamente dos casillas (términos y aviso de privacidad), sin marcar. Las finalidades necesarias se derivan de los documentos vigentes aceptados (`documento_finalidades` y `finalidades.necesaria`), sin identificadores fijos. El servidor exige las versiones vigentes y exactamente las finalidades necesarias de esas versiones; las opcionales no se consienten y los identificadores ajenos se rechazan. Se conservan cuenta, versiones, finalidades, fecha e IP determinada por el servidor, y el control de cambio de versión sigue vigente.

## Reloj ante esperas de bloqueo

El proveedor de tiempo de la unidad de trabajo se propaga como función hasta el repositorio; nunca se congela en un `Date` antes de las esperas.

- Emisión: `createRecoveryCode` lee el reloj después de obtener el bloqueo de la cuenta. `creado_en`, `expira_en`, `reenvio_disponible_en` y la ventana de límites salen de ese instante. El mensaje cifrado se sella con una función que recibe la expiración que se va a persistir, de modo que el vencimiento del correo coincide exactamente con el de SQL.
- Confirmación: `resetWithCode` lee el reloj después del bloqueo de la cuenta y de nuevo después del `SELECT ... FOR UPDATE` del desafío, que también puede esperar. Con ese segundo instante revalida uso, fallos y vencimiento sobre la fila bloqueada; un código cuya expiración es igual o anterior a ese instante se rechaza sin contar fallo ni consumirlo.
- No hay tolerancia añadida ni se redujo la vigencia de 10 minutos.

## Pruebas

Unitarias de política, protección, trabajador, servicio y aplicación; `test/password-recovery.e2e-spec.ts`; `database/tests/recuperacion-contrasena.integration.ts` (33 casos en PostgreSQL desechable, incluidas esperas reales de bloqueo de cuenta y de desafío observadas con `pg_blocking_pids`, frontera exacta de expiración y emisión tras espera: ceros a la izquierda, correo distinto, quinto fallo, vencido, usado, reenviado antes y después de 60 s, tope por hora, enumeración, dos confirmaciones simultáneas, fallos simultáneos, repetición idempotente, cuerpo cambiado, sesiones revocadas, administrador, composición con el trabajador y proveedor simulado) y `database/tests/contrasenas.integration.ts` (repositorio).

## Límites

- Sin prueba contra SMTP/Brevo real, RDS, varias instancias ni dispositivo; el envío usa el `Mailer` configurado y las pruebas un proveedor simulado.
- La solicitud de una cuenta existente hace más trabajo de base de datos que la de una inexistente; no se iguala el tiempo de respuesta.
- Limitador por IP en memoria y de un solo proceso.
