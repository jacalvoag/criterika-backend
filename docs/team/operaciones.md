# Asignación funcional de operaciones de la API

Referencia: [contrato y guía](../openapi/criterika_guia_contrato_v1.md), versión funcional 1.0.2. Todas las rutas llevan el prefijo `/api/v1`.

Esta matriz asigna el caso de uso, los DTO, los controladores y las pruebas HTTP. **La persistencia de todas las operaciones corresponde a José** conforme al [acuerdo del equipo](responsabilidades.md). No implica endpoints implementados.

**Actualización del 28 de noviembre de 2026 (decisión explícita de José).** La entrega e integración HTTP de las 142 operaciones, junto con su persistencia, corresponde ahora a **José**. La columna «Procedencia histórica» conserva el reparto anterior solo para trazabilidad: no es una asignación vigente ni implica que el antiguo titular siga a cargo. Uzzi y Rafael conservan únicamente entregas autónomas de su especialidad (componentes, reglas y proyecciones puras), descritas en [responsabilidades](responsabilidades.md#distribución-vigente-28-de-noviembre-de-2026). Reasignar no completa una operación ni elimina dependencias técnicas.

| Responsable funcional actual | Operaciones                                         |
| ---------------------------- | --------------------------------------------------- |
| José                         | 142, además de toda la base de datos y persistencia |
| Uzzi                         | 0 (entregas autónomas fuera de la API)              |
| Rafael                       | 0 (entregas autónomas fuera de la API)              |

| Procedencia histórica | Operaciones |
| --------------------- | ----------- |
| José                  | 4           |
| Uzzi                  | 69          |
| Rafael                | 69          |

La procedencia se asignó por función: Uzzi mantenía el perfil y las sesiones; Rafael, `/me/economy`, `/me/progress` y las correcciones administrativas de economía/progreso; los medios compartidos eran de Uzzi y la edición administrativa de contenido, de Rafael.

| Método | Ruta                                                     | Responsable funcional actual | Procedencia histórica |
| ------ | -------------------------------------------------------- | ---------------------------- | --------------------- |
| GET    | `/health`                                                | José                         | José                  |
| GET    | `/legal/documents/current`                               | José                         | Uzzi                  |
| GET    | `/legal/documents/{documentVersionId}`                   | José                         | Uzzi                  |
| GET    | `/me/acceptances`                                        | José                         | Uzzi                  |
| POST   | `/me/acceptances`                                        | José                         | Uzzi                  |
| POST   | `/auth/registrations`                                    | José                         | Uzzi                  |
| POST   | `/auth/registrations/{registrationId}/resend`            | José                         | Uzzi                  |
| POST   | `/auth/registrations/{registrationId}/verify`            | José                         | Uzzi                  |
| POST   | `/auth/sessions`                                         | José                         | Uzzi                  |
| POST   | `/auth/refresh`                                          | José                         | Uzzi                  |
| POST   | `/auth/password-reset-requests`                          | José                         | Uzzi                  |
| POST   | `/auth/password-resets`                                  | José                         | Uzzi                  |
| POST   | `/auth/logout`                                           | José                         | Uzzi                  |
| POST   | `/auth/reauthentications`                                | José                         | Uzzi                  |
| POST   | `/admin/auth/challenges`                                 | José                         | Uzzi                  |
| POST   | `/admin/auth/challenges/{challengeId}/resend`            | José                         | Uzzi                  |
| POST   | `/admin/auth/challenges/{challengeId}/verify`            | José                         | Uzzi                  |
| POST   | `/admin/auth/refresh`                                    | José                         | Uzzi                  |
| POST   | `/admin/auth/logout`                                     | José                         | Uzzi                  |
| GET    | `/admin/me`                                              | José                         | Uzzi                  |
| GET    | `/me`                                                    | José                         | Uzzi                  |
| PATCH  | `/me`                                                    | José                         | Uzzi                  |
| PUT    | `/me/avatar`                                             | José                         | Uzzi                  |
| DELETE | `/me/avatar`                                             | José                         | Uzzi                  |
| GET    | `/me/sessions`                                           | José                         | Uzzi                  |
| DELETE | `/me/sessions/{sessionId}`                               | José                         | Uzzi                  |
| GET    | `/me/economy`                                            | José                         | Rafael                |
| GET    | `/me/progress`                                           | José                         | Rafael                |
| GET    | `/me/gem-movements`                                      | José                         | Rafael                |
| PUT    | `/me/password`                                           | José                         | Uzzi                  |
| GET    | `/learning/path`                                         | José                         | Rafael                |
| GET    | `/levels/{levelId}`                                      | José                         | Rafael                |
| GET    | `/me/attempts`                                           | José                         | Rafael                |
| GET    | `/me/attempts/current`                                   | José                         | Rafael                |
| POST   | `/levels/{levelId}/attempts`                             | José                         | Rafael                |
| GET    | `/attempts/{attemptId}`                                  | José                         | Rafael                |
| POST   | `/attempts/{attemptId}/heartbeats`                       | José                         | Rafael                |
| POST   | `/attempts/{attemptId}/abandonments`                     | José                         | Rafael                |
| GET    | `/attempts/{attemptId}/execution`                        | José                         | Rafael                |
| POST   | `/attempts/{attemptId}/executions/{executionId}/answers` | José                         | Rafael                |
| GET    | `/shop/life-packages`                                    | José                         | Rafael                |
| POST   | `/me/life-purchases`                                     | José                         | Rafael                |
| GET    | `/me/life-purchases/{purchaseId}`                        | José                         | Rafael                |
| GET    | `/collection/cards`                                      | José                         | Rafael                |
| GET    | `/collection/cards/{cardId}`                             | José                         | Rafael                |
| POST   | `/collection/cards/{cardId}/evolutions`                  | José                         | Rafael                |
| GET    | `/me/evolution-purchases/{purchaseId}`                   | José                         | Rafael                |
| GET    | `/dictionary/terms`                                      | José                         | Rafael                |
| GET    | `/dictionary/terms/{termId}`                             | José                         | Rafael                |
| GET    | `/privacy/help`                                          | José                         | Uzzi                  |
| GET    | `/me/privacy/export`                                     | José                         | Uzzi                  |
| GET    | `/me/privacy/requests`                                   | José                         | Uzzi                  |
| POST   | `/me/privacy/requests`                                   | José                         | Uzzi                  |
| GET    | `/me/privacy/requests/{requestId}`                       | José                         | Uzzi                  |
| POST   | `/me/privacy/requests/{requestId}/messages`              | José                         | Uzzi                  |
| POST   | `/me/deletion-requests`                                  | José                         | Uzzi                  |
| POST   | `/privacy/intake-challenges`                             | José                         | Uzzi                  |
| POST   | `/privacy/intake-challenges/{challengeId}/resend`        | José                         | Uzzi                  |
| POST   | `/privacy/intake-challenges/{challengeId}/verify`        | José                         | Uzzi                  |
| POST   | `/privacy/requests`                                      | José                         | Uzzi                  |
| GET    | `/privacy/requests/{requestId}`                          | José                         | Uzzi                  |
| POST   | `/privacy/requests/{requestId}/attachments`              | José                         | Uzzi                  |
| POST   | `/privacy/email-confirmations`                           | José                         | Uzzi                  |
| GET    | `/privacy/requests`                                      | José                         | Uzzi                  |
| GET    | `/media/{mediaId}`                                       | José                         | Uzzi                  |
| GET    | `/admin/dashboard`                                       | José                         | Uzzi                  |
| GET    | `/admin/players/{playerId}/sanctions`                    | José                         | Uzzi                  |
| POST   | `/admin/players/{playerId}/sanctions`                    | José                         | Uzzi                  |
| GET    | `/admin/sanctions/{sanctionId}`                          | José                         | Uzzi                  |
| POST   | `/admin/sanctions/{sanctionId}/revocations`              | José                         | Uzzi                  |
| GET    | `/admin/review-cases`                                    | José                         | Uzzi                  |
| GET    | `/admin/review-cases/{caseId}`                           | José                         | Uzzi                  |
| POST   | `/admin/review-cases/{caseId}/resolutions`               | José                         | Uzzi                  |
| GET    | `/admin/units`                                           | José                         | Rafael                |
| POST   | `/admin/units`                                           | José                         | Rafael                |
| POST   | `/admin/units/order`                                     | José                         | Rafael                |
| GET    | `/admin/units/{unitId}`                                  | José                         | Rafael                |
| PATCH  | `/admin/units/{unitId}`                                  | José                         | Rafael                |
| DELETE | `/admin/units/{unitId}`                                  | José                         | Rafael                |
| POST   | `/admin/units/{unitId}/publish`                          | José                         | Rafael                |
| POST   | `/admin/units/{unitId}/disable`                          | José                         | Rafael                |
| POST   | `/admin/units/{unitId}/enable`                           | José                         | Rafael                |
| GET    | `/admin/units/{unitId}/levels`                           | José                         | Rafael                |
| POST   | `/admin/units/{unitId}/levels`                           | José                         | Rafael                |
| POST   | `/admin/units/{unitId}/levels/order`                     | José                         | Rafael                |
| GET    | `/admin/levels/{levelId}`                                | José                         | Rafael                |
| PATCH  | `/admin/levels/{levelId}`                                | José                         | Rafael                |
| DELETE | `/admin/levels/{levelId}`                                | José                         | Rafael                |
| POST   | `/admin/levels/{levelId}/publish`                        | José                         | Rafael                |
| POST   | `/admin/levels/{levelId}/disable`                        | José                         | Rafael                |
| POST   | `/admin/levels/{levelId}/enable`                         | José                         | Rafael                |
| GET    | `/admin/levels/{levelId}/activities`                     | José                         | Rafael                |
| POST   | `/admin/levels/{levelId}/activities`                     | José                         | Rafael                |
| POST   | `/admin/levels/{levelId}/activities/order`               | José                         | Rafael                |
| GET    | `/admin/activities/{activityId}`                         | José                         | Rafael                |
| PATCH  | `/admin/activities/{activityId}`                         | José                         | Rafael                |
| DELETE | `/admin/activities/{activityId}`                         | José                         | Rafael                |
| POST   | `/admin/activities/{activityId}/board-generations`       | José                         | Rafael                |
| POST   | `/admin/activities/{activityId}/board-approval`          | José                         | Rafael                |
| GET    | `/admin/units/{unitId}/card`                             | José                         | Rafael                |
| PUT    | `/admin/units/{unitId}/card`                             | José                         | Rafael                |
| GET    | `/admin/cards/{cardId}`                                  | José                         | Rafael                |
| POST   | `/admin/cards/{cardId}/publish`                          | José                         | Rafael                |
| POST   | `/admin/cards/{cardId}/disable`                          | José                         | Rafael                |
| POST   | `/admin/cards/{cardId}/enable`                           | José                         | Rafael                |
| POST   | `/admin/cards/{cardId}/evolutions/{stage}/disable`       | José                         | Rafael                |
| POST   | `/admin/cards/{cardId}/evolutions/{stage}/enable`        | José                         | Rafael                |
| GET    | `/admin/terms`                                           | José                         | Rafael                |
| POST   | `/admin/terms`                                           | José                         | Rafael                |
| GET    | `/admin/terms/{termId}`                                  | José                         | Rafael                |
| PATCH  | `/admin/terms/{termId}`                                  | José                         | Rafael                |
| DELETE | `/admin/terms/{termId}`                                  | José                         | Rafael                |
| POST   | `/admin/terms/{termId}/publish`                          | José                         | Rafael                |
| POST   | `/admin/terms/{termId}/disable`                          | José                         | Rafael                |
| POST   | `/admin/terms/{termId}/enable`                           | José                         | Rafael                |
| POST   | `/admin/media`                                           | José                         | Uzzi                  |
| DELETE | `/admin/media/{mediaId}`                                 | José                         | Uzzi                  |
| GET    | `/admin/legal/documents`                                 | José                         | Uzzi                  |
| POST   | `/admin/legal/documents`                                 | José                         | Uzzi                  |
| GET    | `/admin/legal/documents/{documentVersionId}`             | José                         | Uzzi                  |
| PUT    | `/admin/legal/documents/{documentVersionId}`             | José                         | Uzzi                  |
| POST   | `/admin/legal/documents/{documentVersionId}/publish`     | José                         | Uzzi                  |
| GET    | `/admin/players`                                         | José                         | Uzzi                  |
| GET    | `/admin/players/{playerId}`                              | José                         | Uzzi                  |
| POST   | `/admin/players/{playerId}/personal-data-accesses`       | José                         | Uzzi                  |
| GET    | `/admin/players/{playerId}/gem-movements`                | José                         | Rafael                |
| POST   | `/admin/players/{playerId}/gem-adjustments`              | José                         | Rafael                |
| POST   | `/admin/players/{playerId}/xp-adjustments`               | José                         | Rafael                |
| POST   | `/admin/players/{playerId}/life-adjustments`             | José                         | Rafael                |
| POST   | `/admin/players/{playerId}/progress-corrections`         | José                         | Rafael                |
| GET    | `/admin/privacy/requests`                                | José                         | Uzzi                  |
| GET    | `/admin/privacy/requests/{requestId}`                    | José                         | Uzzi                  |
| POST   | `/admin/privacy/requests/{requestId}/identity-checks`    | José                         | Uzzi                  |
| POST   | `/admin/privacy/requests/{requestId}/messages`           | José                         | Uzzi                  |
| POST   | `/admin/privacy/requests/{requestId}/extensions`         | José                         | Uzzi                  |
| POST   | `/admin/privacy/requests/{requestId}/resolutions`        | José                         | Uzzi                  |
| POST   | `/admin/privacy/requests/{requestId}/executions`         | José                         | Uzzi                  |
| GET    | `/admin/privacy/executions/{privacyExecutionId}`         | José                         | Uzzi                  |
| GET    | `/admin/privacy/requests/{requestId}/export`             | José                         | Uzzi                  |
| GET    | `/admin/audit-events`                                    | José                         | José                  |
| GET    | `/admin/audit-events/{auditEventId}`                     | José                         | José                  |
| GET    | `/admin/maintenance/status`                              | José                         | José                  |

Comprobación al preparar esta matriz: 142 pares método/ruta únicos, cada uno con un responsable; sin cambios en rutas o reglas del contrato. La actualización del 28 de noviembre de 2026 solo modifica el responsable actual. Toda operación nueva necesita un responsable antes de implementarse.
