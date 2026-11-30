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
3. Con la clave reclamada, dentro de la misma operación: se escribe el binario en el almacenamiento privado (`privacy/media/<uuid>`, solo creación) y se inserta la fila `archivos` como `ACTIVO` sin propietario. Una repetición con la misma clave no escribe un segundo binario; con otro archivo o uso es 409 `IDEMPOTENCY_KEY_REUSED`.
4. Si falla la inserción o su auditoría, el binario se elimina y no queda fila ni clave. Si el almacenamiento no responde, 503 sin efectos. Si no hay bucket configurado (`PRIVACY_S3_BUCKET`), 503.

Un fallo ambiguo del `COMMIT` deja el binario sin borrarlo, porque la fila podría existir; en el peor caso queda un objeto privado sin fila, que nunca se sirve.

## Eliminación

Solo medios de contenido (`CARTA_BASE`, `EVOLUCION`, `ILUSTRACION_UNIDAD`) activos. Avatares, evidencia de privacidad, medios ya borrados o inexistentes: 404.

Se bloquea la fila y luego se comprueba que ninguna carta (borrador o publicada), etapa, cuenta o adjunto de privacidad la referencie; si la hay, 409 `MEDIA_IN_USE` y nada cambia. Las cartas validan sus imágenes con `FOR SHARE`, por lo que una referencia confirmada antes gana (409) y una posterior encuentra el archivo ya no activo.

La fila pasa a `PENDIENTE_BORRADO`; el binario lo retira el ciclo de retención (`FileDeletionService`), que ahora cubre también estos usos. La fila se conserva (otras tablas la referencian con `RESTRICT`).

## Fuera de alcance

La purga de medios nunca referenciados tras 24 h que menciona el contrato no se implementa aquí: requiere una regla de barrido propia en el ciclo de retención. Queda pendiente de decisión.

## Pruebas

`media-image-processor.spec`, `admin-media.service.spec`, `s3-object-storage.spec` y `test/admin-media-postgres.e2e-spec.ts` (`ADMIN_MEDIA_HTTP_TEST=1`) con la aplicación real, PostgreSQL desechable y almacenamiento en memoria. No ejecutado: S3 real, AWS CLI.
