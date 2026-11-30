# Canal externo de privacidad y evidencia privada (P5)

Implementa, con `PRIVACY_SELF_OR_VERIFIED_INTAKE`, la alternativa a la sesión de jugador para quien ya no puede entrar (por ejemplo, tras revocar sesiones por eliminación) o actúa como representante:

| Ruta (`/api/v1`) | Credencial | Éxito |
| --- | --- | --- |
| `POST /privacy/intake-challenges` | pública | `202 Challenge` |
| `POST /privacy/intake-challenges/{challengeId}/resend` | pública | `202 Challenge` (otro `id`) |
| `POST /privacy/intake-challenges/{challengeId}/verify` | pública | `200 PrivacyIntakeSession` |
| `POST /privacy/requests` | `PrivacyIntakeBearer` | `202 PrivacyReceipt` |
| `GET /privacy/requests` | `PrivacyIntakeBearer` | `200 PrivacyStatuses` |
| `GET /privacy/requests/{requestId}` | `PrivacyIntakeBearer` | `200 PrivacyStatus` |
| `POST /privacy/requests/{requestId}/attachments` | `BearerAuth` o `PrivacyIntakeBearer` | `201 MediaInfo` |
| `POST /privacy/email-confirmations` | pública (token del correo) | `204` |

No hay migración: usa `desafios_verificacion` (`ENTRADA_ARCO`, `RECTIFICACION_CORREO`), `solicitudes_privacidad`, `archivos` y `adjuntos_privacidad` de la 0001.

## Piezas

| Pieza | Responsabilidad |
| --- | --- |
| `privacy/privacy-intake.ts` y `repositories/privacy-intake.repository.ts` | Desafío, reenvío, verificación y credencial limitada. |
| `privacy/external-privacy.ts` y `repositories/external-privacy.repository.ts` | Alta externa con `admitPrivacyCase`, folios y estado mínimo por correo. |
| `privacy/privacy-evidence.ts` | Inspección por contenido: PDF por firma y estructura; imágenes con el sanitizador del avatar. |
| `privacy/privacy-attachments.ts` y `repositories/privacy-evidence.repository.ts` | Adjuntos con el lector multipart y `MediaObjects` compartidos. |
| `privacy/email-confirmation.ts` y `repositories/email-confirmation.repository.ts` | Aplicación del correo rectificado. |
| `privacy/privacy-external-http.controller.ts` | Rutas, guards (`PrivacyIntakeGuard`, `PrivacyEvidenceGuard`) y problem+json. |
| `infrastructure/registration/security-mail-*` | Verificadores, correo sellado y envío por el worker existente (Brevo). |
| `operations/privacy/privacy-cases.ts` | `admitPrivacyCase` externa, vínculo del titular y ejecución de `correo`. |

## Códigos y credencial

- El código es de seis dígitos, diez minutos y cinco intentos; se guarda como HMAC con la clave `REGISTRATION_CODE_HMAC_KEY_BASE64` ligado al desafío y al correo, y el correo sale sellado (AES-GCM) por el worker después del commit. Ni el código ni el token se escriben en logs, respuestas de error o pruebas.
- Por correo: 60 s entre códigos y cinco por hora (`429 RATE_LIMITED` con `Retry-After`); el reenvío invalida el código anterior. La respuesta no depende de que exista una cuenta.
- Verificar crea una credencial `TOKEN_ENTRADA_ARCO` de 30 minutos. El token (`pit1.…`) se deriva del ID con la clave del servidor y la base guarda solo su verificador; por eso el replay idempotente devuelve el mismo token sin almacenarlo. No es una sesión de jugador ni acredita identidad: un access token de jugador no sirve aquí (401) y este token no sirve en rutas de jugador.
- Errores de código: `401 CODE_INVALID` (erróneo, usado, agotado o desafío inexistente; el quinto fallo cierra el desafío y se confirma para que cuente) y `401 CODE_EXPIRED` (correcto pero vencido).

## Solicitudes externas

- Mismas reglas de `PrivacyRequestInput` más `nombreSolicitante`; el correo es el del token. `admitPrivacyCase` admite el caso **sin vincular cuenta** aunque el correo coincida, porque el solicitante puede ser representante. El operador vincula la cuenta titular al verificar identidad (`verify` del CLI con `accountId`); sin titular, `execute` responde `HOLDER_REQUIRED`.
- Listado y detalle filtran por `lower(correo_notificaciones)`: incluyen los expedientes creados con sesión cuyo canal es ese correo, que es lo que permite recuperar folios tras la eliminación. Solo exponen `PrivacyStatus`. Otro correo o inexistente: `404`.
- Una `CANCELACION` de `TODOS_MIS_DATOS` abierta para el mismo correo: `409 PRIVACY_REQUEST_PENDING`, bajo el bloqueo consultivo del correo. Todo rechazo revierte el caso y la clave.

## Adjuntos

- El jugador alcanza los expedientes donde es titular; el canal externo, los de su correo. Fuera de eso, `404`.
- Tipo por firma (`415` si no es PNG/JPEG/WebP/PDF). Imágenes: decodificadas y recodificadas sin metadatos, máximo 10 MiB y 4096 px. PDF: cabecera `%PDF-1.0`–`2.0`, `startxref` final que apunta a la tabla o flujo de referencias, `%%EOF` y catálogo; se rechazan JavaScript, acciones (`OpenAction`, `AA`, `Launch`, `SubmitForm`…), archivos incrustados, XFA, cifrado y filtros no inspeccionables, también dentro de flujos Flate (con presupuesto de inflado). Fallos: `422` con `errors[0].path = archivo`.
- Lectura acotada a 10 MiB más márgenes; un `Content-Length` mayor es `413` antes de leer, con `Connection: close`. Cinco documentos por expediente, contados bajo el bloqueo del caso (`422 TOO_MANY`); expediente concluido `409`.
- El archivo se registra `PENDIENTE_BORRADO` con plazo, se sube con clave de servidor bajo el prefijo privado (`<prefijo>media/evidence/<uuid>`) y se activa y vincula en la transacción idempotente. Si algo falla, el worker de purga existente lo borra. La retención del expediente decide después.
- Se sirve solo por `GET /media/{mediaId}` con la regla de evidencia: lo lee el jugador que lo aportó (propietario) en su expediente. Lo aportado por el canal externo no tiene propietario y solo lo ve la administración. Nunca se devuelve URL ni clave de objeto.

## Correo rectificado

1. `execute` de una `RECTIFICACION` aprobada aplica nombre, apellidos y fecha, **no** el correo: comprueba formato y unicidad, crea una confirmación `CONFIRMACION_CORREO` de diez minutos para el nuevo correo y deja el caso `EN_EJECUCION`. El CLI no necesita claves de correo: el secreto no existe todavía.
2. El worker de seguridad arma el token (`pec1.…`, 256 bits) al enviarlo, guarda solo su verificador y reinicia los diez minutos; un reintento arma otro y el anterior deja de valer.
3. `POST /privacy/email-confirmations` bloquea caso, cuenta y confirmación (el mismo orden que `execute`), comprueba token, vigencia, estado y unicidad, cambia solo el correo, marca `correo_confirmado_en`, revoca sesiones y códigos de recuperación y cierra el caso. Errores: `401 CODE_INVALID`, `401 CODE_EXPIRED`, `409` si otra cuenta tomó el correo.
4. Volver a ejecutar un caso `EN_EJECUCION` reemite la confirmación (para un token vencido) sin reaplicar nada.

La constancia queda en `comunicaciones_privacidad` con `autor_tipo = SISTEMA` y la resolución de origen, cuya auditoría identifica al administrador. El disparador genérico no audita escrituras `SISTEMA`; llevarlo a `eventos_auditoria` requiere una migración (pendiente para José si se decide).

## Configuración

| Variable | Uso |
| --- | --- |
| `REGISTRATION_CODE_HMAC_KEY_BASE64`, `REGISTRATION_MAIL_KEY_BASE64` | Existentes; con dominios separados para estos códigos y tokens. |
| `PRIVACY_S3_*` | Existentes; almacenamiento privado de la evidencia. Sin ellas, adjuntar responde `503`. |
| `PRIVACY_EMAIL_CONFIRMATION_URL` | Nueva y opcional: enlace `https` o `criterika:` con el token en el fragmento. |

Límites por dirección: escrituras 20 por minuto, consultas 60.

## Pruebas

- Unitarias: `privacy-evidence.spec.ts`, `external-privacy.spec.ts`, `security-mail-protection.spec.ts`, `security-mail-worker.spec.ts`, `registration-settings.spec.ts`.
- PostgreSQL: `privacidad-entrada`, `privacidad-externa`, `privacidad-adjuntos` y `privacidad-correo-rectificado` (`*.integration.ts`), con concurrencia observada mediante `pg_blocking_pids` para la verificación del código y el límite de cinco adjuntos.
- HTTP: `test/privacy-intake-postgres.e2e-spec.ts` con `PRIVACY_INTAKE_HTTP_TEST=1`, la aplicación compuesta y un adaptador de almacenamiento controlado.
- Sin correo real ni S3 real: el worker usa un mailer de captura y el almacenamiento un mapa en memoria. La entrega real por Brevo y S3 queda para la verificación de José.
