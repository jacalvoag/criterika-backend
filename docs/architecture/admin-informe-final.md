# Informe final de integración administrativa (A11)

Fecha del informe: 2026-11-30. Rama `test/jose-admin-integracion`, sobre A10 (#119), que parte de A9 (#118).

## Estado

Las 83 operaciones de `/admin` del contrato tienen controlador registrado, ruta y evidencia en la matriz (`admin-cobertura.md`, generada y comprobada por `admin-coverage.spec.ts`). **No se declara el cierre del bloque administrativo**: A9 deja tres comportamientos sin completar por HTTP (abajo), y #118, #119 y este informe aún no pasan revisión ni se fusionan.

## Operaciones por bloque

| Bloque | Operaciones | PR |
| --- | --- | --- |
| EXISTENTE | 8 | — |
| A1 | 2 | #107 |
| A2 | 8 | #109 |
| A3 | 9 | #110 |
| A4 | 17 | #111 |
| A5 | 8 | #112 |
| A6 | 2 | #116 |
| A7 | 8 | #113 |
| A8 | 7 | #115 |
| A9 | 9 | #118 |
| A10 | 5 | #119 |

## Validación de esta rama

| Comprobación | Resultado |
| --- | --- |
| TypeScript, `nest build` | correctos |
| oxlint `--type-aware` | solo las dos advertencias previas de `admin-auth.guard.spec.ts` |
| Pruebas unitarias | 2196 aprobadas (181 archivos) |
| Pruebas con aplicación real y PostgreSQL local (las 25 banderas, en serie) | 1339 aprobadas en 55 archivos; 2 omitidas de `s3-storage` (requieren S3 real) |
| Persistencia (`vitest.config.persistence.ts`) | 855 de 856; falla `restauracion-privacidad` por `pg_dump` del entorno, sin relación con estos cambios |

## Pendientes que impiden declarar el cierre

1. **A9, cancelación**: ejecutar una solicitud de cancelación por HTTP devuelve `409 STATE_CONFLICT`. La cola de eliminación es del rol de mantenimiento; la ejecuta el operador. Habilitarla exige una migración con función definidora (decisión de quien aplica migraciones).
2. **A9, resolución improcedente**: queda en `RESUELTA`; el contrato no define su cierre por HTTP y el operador la cierra con `privacy-cli`.
3. **A9, corrección de correo**: `CORREO` se rechaza con `422`; falta el flujo de confirmación del nuevo correo.
4. **Avisos por correo** de mensajes, ampliaciones y resolución: se registran, no se envían.
5. **Revisión y fusión**: #118 y #119 abiertos; deben pasar revisión antes de integrar. Los PR deben quitar a mano el pie de herramienta que el entorno vuelve a añadir.

## No verificado en este entorno

RDS real, correo (Brevo/SMTP), instancias múltiples, dispositivo real, la suite SQL de Python y S3 con binarios de titulares para la exportación de A9. La carga y el borrado de medios (A6) fueron comprobados por José en AWS real tras la fusión de #116.

## Las 83 operaciones

| Método | Ruta relativa a `/api/v1` | Bloque | Estado | Rama / PR | Evidencia |
| --- | --- | --- | --- | --- | --- |
| POST | `/admin/auth/challenges` | EXISTENTE | Implementada (existente) | — | test/admin-login.e2e-spec; test/admin-session.e2e-spec |
| POST | `/admin/auth/challenges/{challengeId}/resend` | EXISTENTE | Implementada (existente) | — | test/admin-login.e2e-spec; test/admin-session.e2e-spec |
| POST | `/admin/auth/challenges/{challengeId}/verify` | EXISTENTE | Implementada (existente) | — | test/admin-login.e2e-spec; test/admin-session.e2e-spec |
| POST | `/admin/auth/refresh` | EXISTENTE | Implementada (existente) | — | test/admin-login.e2e-spec; test/admin-session.e2e-spec |
| POST | `/admin/auth/logout` | EXISTENTE | Implementada (existente) | — | test/admin-login.e2e-spec; test/admin-session.e2e-spec |
| GET | `/admin/me` | A1 | Implementada | `feat/jose-admin-identidad-resumen` · https://github.com/jacalvoag/criterika-backend/pull/107 | admin-overview.service.spec; test/admin-overview.e2e-spec; test/admin-overview-postgres.e2e-spec (ADMIN_OVERVIEW_HTTP_TEST) |
| GET | `/admin/dashboard` | A1 | Implementada | `feat/jose-admin-identidad-resumen` · https://github.com/jacalvoag/criterika-backend/pull/107 | admin-overview.service.spec; test/admin-overview.e2e-spec; test/admin-overview-postgres.e2e-spec (ADMIN_OVERVIEW_HTTP_TEST) |
| GET | `/admin/units` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| POST | `/admin/units` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| POST | `/admin/units/order` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| GET | `/admin/units/{unitId}` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| PATCH | `/admin/units/{unitId}` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| DELETE | `/admin/units/{unitId}` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| POST | `/admin/units/{unitId}/publish` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| POST | `/admin/units/{unitId}/disable` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| POST | `/admin/units/{unitId}/enable` | A3 | Implementada | `feat/jose-admin-unidades-http` · https://github.com/jacalvoag/criterika-backend/pull/110 | admin-unit-view.spec; admin-unit-request.spec; admin-unit.service.spec; admin-write-service.spec; test/admin-units.e2e-spec; test/admin-units-postgres.e2e-spec (ADMIN_UNITS_HTTP_TEST) |
| GET | `/admin/units/{unitId}/levels` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/units/{unitId}/levels` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/units/{unitId}/levels/order` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| GET | `/admin/levels/{levelId}` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| PATCH | `/admin/levels/{levelId}` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| DELETE | `/admin/levels/{levelId}` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/levels/{levelId}/publish` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/levels/{levelId}/disable` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/levels/{levelId}/enable` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| GET | `/admin/levels/{levelId}/activities` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/levels/{levelId}/activities` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/levels/{levelId}/activities/order` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| GET | `/admin/activities/{activityId}` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| PATCH | `/admin/activities/{activityId}` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| DELETE | `/admin/activities/{activityId}` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/activities/{activityId}/board-generations` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| POST | `/admin/activities/{activityId}/board-approval` | A4 | Implementada | `feat/jose-admin-niveles-actividades-http` · 111 | admin-level-request.spec; admin-level-view.spec; admin-level.service.spec; admin-activity.service.spec; admin-activity-content.spec; test/admin-levels-activities.e2e-spec; test/admin-levels-activities-postgres.e2e-spec; docs/architecture/admin-niveles-actividades.md |
| GET | `/admin/units/{unitId}/card` | A5 | Implementada | `feat/jose-admin-cartas-http` · 112 | admin-card-request.spec; admin-card-view.spec; admin-card.service.spec; test/admin-cards.e2e-spec; test/admin-cards-postgres.e2e-spec; docs/architecture/admin-cartas.md |
| PUT | `/admin/units/{unitId}/card` | A5 | Implementada | `feat/jose-admin-cartas-http` · 112 | admin-card-request.spec; admin-card-view.spec; admin-card.service.spec; test/admin-cards.e2e-spec; test/admin-cards-postgres.e2e-spec; docs/architecture/admin-cartas.md |
| GET | `/admin/cards/{cardId}` | A5 | Implementada | `feat/jose-admin-cartas-http` · 112 | admin-card-request.spec; admin-card-view.spec; admin-card.service.spec; test/admin-cards.e2e-spec; test/admin-cards-postgres.e2e-spec; docs/architecture/admin-cartas.md |
| POST | `/admin/cards/{cardId}/publish` | A5 | Implementada | `feat/jose-admin-cartas-http` · 112 | admin-card-request.spec; admin-card-view.spec; admin-card.service.spec; test/admin-cards.e2e-spec; test/admin-cards-postgres.e2e-spec; docs/architecture/admin-cartas.md |
| POST | `/admin/cards/{cardId}/disable` | A5 | Implementada | `feat/jose-admin-cartas-http` · 112 | admin-card-request.spec; admin-card-view.spec; admin-card.service.spec; test/admin-cards.e2e-spec; test/admin-cards-postgres.e2e-spec; docs/architecture/admin-cartas.md |
| POST | `/admin/cards/{cardId}/enable` | A5 | Implementada | `feat/jose-admin-cartas-http` · 112 | admin-card-request.spec; admin-card-view.spec; admin-card.service.spec; test/admin-cards.e2e-spec; test/admin-cards-postgres.e2e-spec; docs/architecture/admin-cartas.md |
| POST | `/admin/cards/{cardId}/evolutions/{stage}/disable` | A5 | Implementada | `feat/jose-admin-cartas-http` · 112 | admin-card-request.spec; admin-card-view.spec; admin-card.service.spec; test/admin-cards.e2e-spec; test/admin-cards-postgres.e2e-spec; docs/architecture/admin-cartas.md |
| POST | `/admin/cards/{cardId}/evolutions/{stage}/enable` | A5 | Implementada | `feat/jose-admin-cartas-http` · 112 | admin-card-request.spec; admin-card-view.spec; admin-card.service.spec; test/admin-cards.e2e-spec; test/admin-cards-postgres.e2e-spec; docs/architecture/admin-cartas.md |
| GET | `/admin/terms` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/terms` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| GET | `/admin/terms/{termId}` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| PATCH | `/admin/terms/{termId}` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| DELETE | `/admin/terms/{termId}` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/terms/{termId}/publish` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/terms/{termId}/disable` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/terms/{termId}/enable` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/media` | A6 | Implementada | `feat/jose-admin-medios-http` · 116 | media-image-processor.spec; admin-media.service.spec; s3-object-storage.spec; integral-retention.service.spec; deploy/privacy/iam-policy.spec; test/admin-media-postgres.e2e-spec; docs/architecture/admin-medios.md |
| DELETE | `/admin/media/{mediaId}` | A6 | Implementada | `feat/jose-admin-medios-http` · 116 | media-image-processor.spec; admin-media.service.spec; s3-object-storage.spec; integral-retention.service.spec; deploy/privacy/iam-policy.spec; test/admin-media-postgres.e2e-spec; docs/architecture/admin-medios.md |
| GET | `/admin/players` | A7 | Implementada | `feat/jose-admin-jugadores-http` · 113 | admin-player-request.spec; admin-player-state.spec; admin-player.service.spec; admin-recent-identity.guard.spec; test/admin-players.e2e-spec; test/admin-players-postgres.e2e-spec; docs/architecture/admin-jugadores.md |
| GET | `/admin/players/{playerId}` | A7 | Implementada | `feat/jose-admin-jugadores-http` · 113 | admin-player-request.spec; admin-player-state.spec; admin-player.service.spec; admin-recent-identity.guard.spec; test/admin-players.e2e-spec; test/admin-players-postgres.e2e-spec; docs/architecture/admin-jugadores.md |
| POST | `/admin/players/{playerId}/personal-data-accesses` | A7 | Implementada | `feat/jose-admin-jugadores-http` · 113 | admin-player-request.spec; admin-player-state.spec; admin-player.service.spec; admin-recent-identity.guard.spec; test/admin-players.e2e-spec; test/admin-players-postgres.e2e-spec; docs/architecture/admin-jugadores.md |
| GET | `/admin/players/{playerId}/gem-movements` | A7 | Implementada | `feat/jose-admin-jugadores-http` · 113 | admin-player-request.spec; admin-player-state.spec; admin-player.service.spec; admin-recent-identity.guard.spec; test/admin-players.e2e-spec; test/admin-players-postgres.e2e-spec; docs/architecture/admin-jugadores.md |
| POST | `/admin/players/{playerId}/gem-adjustments` | A7 | Implementada | `feat/jose-admin-jugadores-http` · 113 | admin-player-request.spec; admin-player-state.spec; admin-player.service.spec; admin-recent-identity.guard.spec; test/admin-players.e2e-spec; test/admin-players-postgres.e2e-spec; docs/architecture/admin-jugadores.md |
| POST | `/admin/players/{playerId}/xp-adjustments` | A7 | Implementada | `feat/jose-admin-jugadores-http` · 113 | admin-player-request.spec; admin-player-state.spec; admin-player.service.spec; admin-recent-identity.guard.spec; test/admin-players.e2e-spec; test/admin-players-postgres.e2e-spec; docs/architecture/admin-jugadores.md |
| POST | `/admin/players/{playerId}/life-adjustments` | A7 | Implementada | `feat/jose-admin-jugadores-http` · 113 | admin-player-request.spec; admin-player-state.spec; admin-player.service.spec; admin-recent-identity.guard.spec; test/admin-players.e2e-spec; test/admin-players-postgres.e2e-spec; docs/architecture/admin-jugadores.md |
| POST | `/admin/players/{playerId}/progress-corrections` | A7 | Implementada | `feat/jose-admin-jugadores-http` · 113 | admin-player-request.spec; admin-player-state.spec; admin-player.service.spec; admin-recent-identity.guard.spec; test/admin-players.e2e-spec; test/admin-players-postgres.e2e-spec; docs/architecture/admin-jugadores.md |
| GET | `/admin/players/{playerId}/sanctions` | A8 | Implementada | `feat/jose-admin-sanciones-http` · 115 | admin-moderation-request.spec; test/admin-moderation-postgres.e2e-spec; docs/architecture/admin-moderacion.md |
| POST | `/admin/players/{playerId}/sanctions` | A8 | Implementada | `feat/jose-admin-sanciones-http` · 115 | admin-moderation-request.spec; test/admin-moderation-postgres.e2e-spec; docs/architecture/admin-moderacion.md |
| GET | `/admin/sanctions/{sanctionId}` | A8 | Implementada | `feat/jose-admin-sanciones-http` · 115 | admin-moderation-request.spec; test/admin-moderation-postgres.e2e-spec; docs/architecture/admin-moderacion.md |
| POST | `/admin/sanctions/{sanctionId}/revocations` | A8 | Implementada | `feat/jose-admin-sanciones-http` · 115 | admin-moderation-request.spec; test/admin-moderation-postgres.e2e-spec; docs/architecture/admin-moderacion.md |
| GET | `/admin/review-cases` | A8 | Implementada | `feat/jose-admin-sanciones-http` · 115 | admin-moderation-request.spec; test/admin-moderation-postgres.e2e-spec; docs/architecture/admin-moderacion.md |
| GET | `/admin/review-cases/{caseId}` | A8 | Implementada | `feat/jose-admin-sanciones-http` · 115 | admin-moderation-request.spec; test/admin-moderation-postgres.e2e-spec; docs/architecture/admin-moderacion.md |
| POST | `/admin/review-cases/{caseId}/resolutions` | A8 | Implementada | `feat/jose-admin-sanciones-http` · 115 | admin-moderation-request.spec; test/admin-moderation-postgres.e2e-spec; docs/architecture/admin-moderacion.md |
| GET | `/admin/privacy/requests` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| GET | `/admin/privacy/requests/{requestId}` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| POST | `/admin/privacy/requests/{requestId}/identity-checks` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| POST | `/admin/privacy/requests/{requestId}/messages` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| POST | `/admin/privacy/requests/{requestId}/extensions` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| POST | `/admin/privacy/requests/{requestId}/resolutions` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| POST | `/admin/privacy/requests/{requestId}/executions` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| GET | `/admin/privacy/executions/{privacyExecutionId}` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| GET | `/admin/privacy/requests/{requestId}/export` | A9 | Implementada | `feat/jose-admin-privacidad-http` · 118 | admin-privacy-request.spec; test/admin-privacy-postgres.e2e-spec; docs/architecture/admin-privacidad.md |
| GET | `/admin/legal/documents` | A10 | Implementada (existente) | — | test/admin-legal-documents.e2e-spec; test/admin-legal-drafts.e2e-spec (y variantes -postgres) |
| POST | `/admin/legal/documents` | A10 | Implementada (existente) | — | test/admin-legal-documents.e2e-spec; test/admin-legal-drafts.e2e-spec (y variantes -postgres) |
| GET | `/admin/legal/documents/{documentVersionId}` | A10 | Implementada (existente) | — | test/admin-legal-documents.e2e-spec; test/admin-legal-drafts.e2e-spec (y variantes -postgres) |
| PUT | `/admin/legal/documents/{documentVersionId}` | A10 | Implementada (existente) | — | test/admin-legal-documents.e2e-spec; test/admin-legal-drafts.e2e-spec (y variantes -postgres) |
| POST | `/admin/legal/documents/{documentVersionId}/publish` | A10 | Implementada | `feat/jose-admin-publicacion-legal-http` · 119 | test/admin-legal-publication-postgres.e2e-spec; docs/architecture/admin-publicacion-legal.md |
| GET | `/admin/audit-events` | EXISTENTE | Implementada (existente) | — | test/admin-audit-events.e2e-spec; test/admin-audit-events-postgres.e2e-spec |
| GET | `/admin/audit-events/{auditEventId}` | EXISTENTE | Implementada (existente) | — | test/admin-audit-events.e2e-spec; test/admin-audit-events-postgres.e2e-spec |
| GET | `/admin/maintenance/status` | EXISTENTE | Implementada (existente) | — | test/admin-maintenance-status.e2e-spec; test/admin-maintenance-postgres.e2e-spec |
