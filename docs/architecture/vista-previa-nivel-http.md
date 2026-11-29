# Vista previa de nivel del jugador

`GET /api/v1/levels/{levelId}` consulta el nivel publicado, sus actividades y
criterios públicos, la política de recompensa y los motivos que impiden iniciar.
Requiere un token de jugador; las consultas son propias y siguen disponibles si
la cuenta tiene una sanción o aceptaciones pendientes. No inicia un intento,
reserva una vida ni evalúa respuestas.

La consulta revalida la sesión y lee nivel, camino completo, vidas, intento,
estado de cuenta y aceptación en una sola transacción de lectura. Calcula la
disponibilidad a la hora del servidor. Si el intento activo ya venció, proyecta
el consumo de su vida al vencimiento y la regeneración posterior sin persistir
el cierre. Cuando falte la carta de un nivel final, comunica el bloqueo y una
política de recompensa con `cartaId: null`. La comprobación de inicio deberá
revalidar todo bajo sus propios bloqueos; esta vista no autoriza una operación.

Los criterios se validan y proyectan campo por campo. No se consultan los
contenidos de actividades en esta operación y no se envían claves, soluciones
ni estado interno. El guard limita la ruta a 60 solicitudes por IP por minuto
antes de autenticar; el limitador es local al proceso, por lo que se mantiene
la topología de una sola instancia. Las respuestas incluyen `no-store` y
`X-Request-Id`; las solicitudes inválidas no consultan el servicio.

Si no hay documentos legales vigentes, responde `503 LEGAL_CONFIGURATION_MISSING`;
una aceptación pendiente produce una vista válida
con `ACEPTACION_REQUERIDA`. Las instrucciones se validan en puntos de código
Unicode y se entregan sin truncar ni normalizar.

La regla actual de estado de cuenta todavía no produce `EDAD_NO_ADMITIDA` y
se conserva esa limitación de la capacidad de cuentas. Las rutas de inicio,
ejecución, respuestas, heartbeat y abandono son trabajo adicional.

La prueba de persistencia `database/tests/level-preview.integration.ts` requiere
las dos URL de prueba documentadas en `flujo-jugable-persistencia.md`; reinicia
las tablas, así que solo admite una base local desechable `criterika_prueba_*`.
En esa prueba la sesión, el contenido, las vidas y el estado de cuenta se leen
de PostgreSQL; el resultado de aceptación legal se simula.

`LEVEL_PREVIEW_HTTP_TEST=1` habilita la suite
`test/level-preview-postgres.e2e-spec.ts`: usa AppModule, token firmado,
repositorios y capacidad legal reales. Solo admite una base local desechable y
vacía las tablas; cubre documentos ausentes, aceptación pendiente y concedida,
Unicode, sesiones inválidas, cuenta no habilitada y ausencia de escrituras.
