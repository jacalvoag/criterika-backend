# Cobertura de operaciones administrativas

Generado por `src/operations/admin/admin-coverage.spec.ts` a partir de `docs/openapi/criterika_openapi_v1.yaml`, de los controladores declarados bajo `/api/v1/admin` que además forman parte de la composición real de `AppModule` (módulos importados, incluidos los dinámicos) y de `docs/architecture/admin-cobertura-evidencia.json`. «Definido en OpenAPI» no cuenta como implementado: solo hay «Implementada» cuando existe un controlador declarado y compuesto en `AppModule`, y la evidencia indica qué lo prueba.

Para regenerar: `ADMIN_COVERAGE_UPDATE=1 npx vitest run src/operations/admin/admin-coverage.spec.ts`.

Operaciones bajo `/admin`: 83. Con controlador registrado: 48. Pendientes: 35.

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
| GET | `/admin/units/{unitId}/card` | A5 | Pendiente | — | — |
| PUT | `/admin/units/{unitId}/card` | A5 | Pendiente | — | — |
| GET | `/admin/cards/{cardId}` | A5 | Pendiente | — | — |
| POST | `/admin/cards/{cardId}/publish` | A5 | Pendiente | — | — |
| POST | `/admin/cards/{cardId}/disable` | A5 | Pendiente | — | — |
| POST | `/admin/cards/{cardId}/enable` | A5 | Pendiente | — | — |
| POST | `/admin/cards/{cardId}/evolutions/{stage}/disable` | A5 | Pendiente | — | — |
| POST | `/admin/cards/{cardId}/evolutions/{stage}/enable` | A5 | Pendiente | — | — |
| GET | `/admin/terms` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/terms` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| GET | `/admin/terms/{termId}` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| PATCH | `/admin/terms/{termId}` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| DELETE | `/admin/terms/{termId}` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/terms/{termId}/publish` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/terms/{termId}/disable` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/terms/{termId}/enable` | A2 | Implementada | `feat/jose-admin-diccionario-http` · https://github.com/jacalvoag/criterika-backend/pull/109 | admin-term.service.spec; admin-term-request.spec; admin-write-executor.spec; test/admin-terms.e2e-spec; test/admin-terms-postgres.e2e-spec (ADMIN_TERMS_HTTP_TEST) |
| POST | `/admin/media` | A6 | Pendiente | — | — |
| DELETE | `/admin/media/{mediaId}` | A6 | Pendiente | — | — |
| GET | `/admin/players` | A7 | Pendiente | — | — |
| GET | `/admin/players/{playerId}` | A7 | Pendiente | — | — |
| POST | `/admin/players/{playerId}/personal-data-accesses` | A7 | Pendiente | — | — |
| GET | `/admin/players/{playerId}/gem-movements` | A7 | Pendiente | — | — |
| POST | `/admin/players/{playerId}/gem-adjustments` | A7 | Pendiente | — | — |
| POST | `/admin/players/{playerId}/xp-adjustments` | A7 | Pendiente | — | — |
| POST | `/admin/players/{playerId}/life-adjustments` | A7 | Pendiente | — | — |
| POST | `/admin/players/{playerId}/progress-corrections` | A7 | Pendiente | — | — |
| GET | `/admin/players/{playerId}/sanctions` | A8 | Pendiente | — | — |
| POST | `/admin/players/{playerId}/sanctions` | A8 | Pendiente | — | — |
| GET | `/admin/sanctions/{sanctionId}` | A8 | Pendiente | — | — |
| POST | `/admin/sanctions/{sanctionId}/revocations` | A8 | Pendiente | — | — |
| GET | `/admin/review-cases` | A8 | Pendiente | — | — |
| GET | `/admin/review-cases/{caseId}` | A8 | Pendiente | — | — |
| POST | `/admin/review-cases/{caseId}/resolutions` | A8 | Pendiente | — | — |
| GET | `/admin/privacy/requests` | A9 | Pendiente | — | — |
| GET | `/admin/privacy/requests/{requestId}` | A9 | Pendiente | — | — |
| POST | `/admin/privacy/requests/{requestId}/identity-checks` | A9 | Pendiente | — | — |
| POST | `/admin/privacy/requests/{requestId}/messages` | A9 | Pendiente | — | — |
| POST | `/admin/privacy/requests/{requestId}/extensions` | A9 | Pendiente | — | — |
| POST | `/admin/privacy/requests/{requestId}/resolutions` | A9 | Pendiente | — | — |
| POST | `/admin/privacy/requests/{requestId}/executions` | A9 | Pendiente | — | — |
| GET | `/admin/privacy/executions/{privacyExecutionId}` | A9 | Pendiente | — | — |
| GET | `/admin/privacy/requests/{requestId}/export` | A9 | Pendiente | — | — |
| GET | `/admin/legal/documents` | A10 | Implementada (existente) | — | test/admin-legal-documents.e2e-spec; test/admin-legal-drafts.e2e-spec (y variantes -postgres) |
| POST | `/admin/legal/documents` | A10 | Implementada (existente) | — | test/admin-legal-documents.e2e-spec; test/admin-legal-drafts.e2e-spec (y variantes -postgres) |
| GET | `/admin/legal/documents/{documentVersionId}` | A10 | Implementada (existente) | — | test/admin-legal-documents.e2e-spec; test/admin-legal-drafts.e2e-spec (y variantes -postgres) |
| PUT | `/admin/legal/documents/{documentVersionId}` | A10 | Implementada (existente) | — | test/admin-legal-documents.e2e-spec; test/admin-legal-drafts.e2e-spec (y variantes -postgres) |
| POST | `/admin/legal/documents/{documentVersionId}/publish` | A10 | Pendiente | — | — |
| GET | `/admin/audit-events` | EXISTENTE | Implementada (existente) | — | test/admin-audit-events.e2e-spec; test/admin-audit-events-postgres.e2e-spec |
| GET | `/admin/audit-events/{auditEventId}` | EXISTENTE | Implementada (existente) | — | test/admin-audit-events.e2e-spec; test/admin-audit-events-postgres.e2e-spec |
| GET | `/admin/maintenance/status` | EXISTENTE | Implementada (existente) | — | test/admin-maintenance-status.e2e-spec; test/admin-maintenance-postgres.e2e-spec |
