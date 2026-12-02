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
| `privacy/privacy-external-http.controller.ts` | Rutas, guards (`PrivacyIntakeGuard`, `PrivacyEvidenceGuard`) y problem+json. |
| `infrastructure/registration/security-mail-*` | Verificadores, correo sellado y envío por el worker existente (Brevo). |
| `operations/privacy/privacy-cases.ts` | `admitPrivacyCase` externa y vínculo del titular. |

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

El canal externo no tiene un mecanismo propio de confirmación de correo. Una rectificación de `correo` aprobada se ejecuta por la administración (`docs/architecture/admin-privacidad.md`): `EmailRectification` emite el token de un uso, sellado en el correo que envía el worker de seguridad (`EMAIL_RECTIFICATION`), y `POST /privacy/email-confirmations` lo confirma. El `execute` del CLI no aplica `correo` y lo rechaza como `INVALID_RECTIFICATION`.

## Configuración

| Variable | Uso |
| --- | --- |
| `REGISTRATION_CODE_HMAC_KEY_BASE64`, `REGISTRATION_MAIL_KEY_BASE64` | Existentes; con dominios separados para estos códigos y tokens. |
| `PRIVACY_S3_*` | Existentes; almacenamiento privado de la evidencia. Sin ellas, adjuntar responde `503`. |

Límites por dirección: escrituras 20 por minuto, consultas 60.

## Pruebas

- Unitarias: `privacy-evidence.spec.ts`, `external-privacy.spec.ts`, `security-mail-protection.spec.ts`, `security-mail-worker.spec.ts`, `registration-settings.spec.ts`.
- PostgreSQL: `privacidad-entrada`, `privacidad-externa` y `privacidad-adjuntos` (`*.integration.ts`), con concurrencia observada mediante `pg_blocking_pids` para la verificación del código y el límite de cinco adjuntos.
- HTTP: `test/privacy-intake-postgres.e2e-spec.ts` con `PRIVACY_INTAKE_HTTP_TEST=1`, la aplicación compuesta y un adaptador de almacenamiento controlado.
- Sin correo real ni S3 real: el worker usa un mailer de captura y el almacenamiento un mapa en memoria. La entrega real por Brevo y S3 queda para la verificación de José.
