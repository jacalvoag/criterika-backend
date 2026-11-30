# Medios administrativos

Bloque A6. Dos operaciones bajo `/api/v1/admin/media`, con permiso `ADMIN_MANAGE`. Una sesión de jugador recibe 401.

| Operación | Idempotencia | Resultado |
| --- | --- | --- |
| `POST /media` (multipart: `archivo`, `uso`) | `Idempotency-Key` | 201 `MediaInfo` |
| `DELETE /media/{mediaId}` | `Idempotency-Key` | 204 |

Nada de esto devuelve URL ni sirve el binario: los medios son privados y las cartas los consumen por id.

## Carga

1. Antes de reclamar la clave: forma multipart (un archivo `archivo`, un campo `uso` de `CARTA_BASE`, `EVOLUCION` o `ILUSTRACION_UNIDAD`; cualquier otro campo o archivo, 400; `uso` fuera del conjunto, 422; contenido no multipart, 415; más de 5 MiB, 413).
2. `MediaImageProcessor` (`sharp`) decide el tipo por los bytes, no por el nombre ni el tipo declarado. Solo PNG, JPEG y WebP. Se decodifica y se vuelve a codificar, de modo que EXIF, XMP, ICC, comentarios y bytes sobrantes no se conservan; la orientación EXIF se aplica antes. Se rechaza animado, corrupto o con más de 4096 por lado (422), y se limita el número de píxeles de entrada y la concurrencia (2 a la vez, 15 s por imagen). Los errores del decodificador nunca salen: solo un código estable (`MEDIA_CORRUPT`, `MEDIA_ANIMATED`, `MEDIA_DIMENSIONS`, `MEDIA_TYPE_UNSUPPORTED`, `MEDIA_TOO_LARGE`, `MEDIA_EMPTY`).
3. Se confirma una fila `archivos` en estado `REGISTRADO` con la clave del objeto (`<prefijo>media/<uuid>`): es la intención durable. Las cartas exigen `ACTIVO`, así que nadie puede referenciarla. Si en ese momento la sesión ya no es válida, 401 sin efectos.
4. Con la clave idempotente reclamada, en una sola transacción y en este orden:
   1. se bloquea la reserva (`id`, clave del objeto, estado `REGISTRADO`, `FOR UPDATE`). El barrido de retención toma filas con `FOR UPDATE SKIP LOCKED`, así que mientras la carga la tiene bloqueada el barrido la omite. Si mantenimiento ya la programó o borró, no se encuentra y la respuesta es 409 `STATE_CONFLICT` sin ninguna llamada al almacenamiento;
   2. se vuelve a autorizar al administrador con un reloj nuevo, porque la espera por la fila puede ser larga: una sesión vencida da 401 sin escritura y la reserva queda recuperable por la compensación o el barrido;
   3. se escribe el binario (solo creación);
   4. la fila pasa a `ACTIVO`;
   5. el COMMIT libera el bloqueo.

   Una repetición con la misma clave no escribe otro binario; con otro archivo o uso es 409 `IDEMPOTENCY_KEY_REUSED`. Una repetición con la misma clave no escribe otro binario; con otro archivo o uso es 409 `IDEMPOTENCY_KEY_REUSED`.
5. Si la carga no quedó confirmada (rechazo, sesión vencida, fallo del almacenamiento o de la auditoría, repetición, acuse del COMMIT perdido), la reserva pasa a `PENDIENTE_BORRADO` con 5 minutos de margen, más que el tiempo máximo del PUT. Esa actualización solo afecta a `REGISTRADO`: nunca retira un archivo cuyo COMMIT sí se confirmó aunque la respuesta se haya perdido. El ciclo de retención borra el binario si existe y marca la fila `BORRADO`.
6. Si la compensación misma falla o el proceso cae, la reserva queda `REGISTRADO` y el barrido (abajo) la toma pasada una hora. Por eso un objeto escrito siempre tiene una fila que lo localiza.

Fallos del almacenamiento: 503 sin efectos visibles. Sin bucket configurado: 503.

## Eliminación

Solo medios de contenido (`CARTA_BASE`, `EVOLUCION`, `ILUSTRACION_UNIDAD`) activos. Avatares, evidencia de privacidad, medios ya borrados o inexistentes: 404.

Se bloquea la fila y luego se comprueba que ninguna carta (borrador o publicada), etapa, cuenta o adjunto de privacidad la referencie; si la hay, 409 `MEDIA_IN_USE` y nada cambia. Las cartas validan sus imágenes con `FOR SHARE`, por lo que una referencia confirmada antes gana (409) y una posterior encuentra el archivo ya no activo.

La fila pasa a `PENDIENTE_BORRADO`; el binario lo retira el ciclo de retención (`FileDeletionService`), que ahora cubre también estos usos. La fila se conserva (otras tablas la referencian con `RESTRICT`).

## Barrido de medios sin uso

`PostgresIntegralRetentionRepository.sweepUnusedMedia`, dentro del ciclo de retención (categoría `media`, lotes acotados, reloj del servidor):

- `ACTIVO` de contenido con 24 horas o más y sin referencia de cartas (borrador o publicada), etapas, cuentas ni adjuntos.
- `REGISTRADO` con una hora o más (cargas que no terminaron).
- Se bloquean los candidatos con `FOR UPDATE SKIP LOCKED` y las referencias se vuelven a comprobar en una segunda sentencia; una carta que valida el archivo con `FOR SHARE` lo hace omitir o ya es visible. Respeta `retencion_bloqueada`.
- Solo cambia el estado a `PENDIENTE_BORRADO`; el retiro físico es de la fase de borrado existente. Un fallo de almacenamiento deja la fila pendiente y se reintenta; los pendientes y errores entran en el estado de la tarea `DEPURACION` (`RETENTION_MEDIA_FAILED`, `FILE_STORAGE_DELETE_FAILED`).

## Permisos AWS y configuración

El PUT usa `s3:PutObject` sobre `<PRIVACY_S3_PREFIX>media/*` del bucket de archivos. `deploy/privacy/iam-policy.py` lo concede solo en ese subprefijo y niega la escritura sin `If-None-Match` (creación condicional); no amplía las escrituras del registro ni de los respaldos. Quien aplica la política al rol de EC2 debe revisarla y hacer la prueba real; esa prueba no está hecha.

El proceso de la API (no solo el worker) necesita `AWS_REGION`, `PRIVACY_S3_BUCKET` y `PRIVACY_S3_PREFIX` (por defecto `privacy/`), más `AWS_CLI_BIN` si `aws` no está en el PATH. Sin `PRIVACY_S3_BUCKET` la carga responde 503; con bucket y sin región la API no arranca.

## Pruebas

`media-image-processor.spec`, `admin-media.service.spec`, `s3-object-storage.spec`, `integral-retention.service.spec`, `deploy/privacy/iam-policy.spec.ts` y `test/admin-media-postgres.e2e-spec.ts` (`ADMIN_MEDIA_HTTP_TEST=1`) con la aplicación real, PostgreSQL desechable y almacenamiento en memoria. Los fallos del almacenamiento (PUT rechazado, acuse perdido, borrado fallido) son simulaciones, no pruebas de S3. No ejecutado: S3 real, AWS CLI, IAM efectivo del rol de EC2.
