# Sesion de administrador, permisos y rutas protegidas

## Refresh y cierre

- `POST /api/v1/admin/auth/refresh` y `/logout` leen el secreto solo de la cookie `criterika_admin_refresh` (exactamente una ocurrencia).
- Ambas exigen `Origin` exacto de `ADMIN_PANEL_ORIGINS` (lista separada por coma, sin ruta) y `X-CSRF-Guard: 1`. Lista vacia: se rechaza todo con 403 `CSRF_REJECTED`. Esta validacion va antes que cualquier otra.
- Refresh: compare-and-swap del hash; el vencimiento de ocho horas fijado en el acceso no se extiende. Un refresh anterior revoca la sesion (`REFRESH_REUSED`). Un refresh de jugador no se acepta (se pide rol ADMINISTRADOR). Idempotente con recuperacion de cinco minutos; la respuesta guardada lleva el nuevo secreto cifrado y el controlador lo mueve a la cookie.
- Logout: no necesita access vigente. Revoca la sesion de la cookie (tambien con el refresh anterior) y expira la cookie con el mismo Path. Sin sesion activa de administrador: 401 y cookie expirada.
- Toda respuesta 401 de estas rutas expira la cookie.

## Guardas

- `AdminAuthGuard`: token con audiencia de administrador (`JWT_ADMIN_AUDIENCE`) + sesion activa de rol ADMINISTRADOR. Un token de jugador no pasa y viceversa.
- `RequireAdminPermission('ADMIN_MANAGE')` combina autenticacion y permiso; una ruta sin permiso declarado se cierra con 403 `OPERATION_FORBIDDEN`.
- Los tres administradores predefinidos comparten rol y reciben AUTH_ADMIN, ADMIN_MANAGE, ADMIN_PRIVACY y ADMIN_AUDIT_READ (`admin-permissions.ts`). La comprobacion por ruta queda explicita para poder estrechar un rol sin tocar rutas.
- `AdminSecurityModule` exporta verificador y guardas para modulos con rutas de administrador.
- `SessionAuthGuard` acepta jugador o administrador y se usa en `/auth/logout` y `/auth/reauthentications`, que el contrato abre a ambos roles. `RecentIdentityGuard` funciona con cualquier sesion.

## Reautenticacion de administrador

Reutiliza `SessionReauthentication` sin cambios: ventana de cinco minutos, limite de cinco fallos por cuenta y contexto de transaccion ADMINISTRADOR.

## Limites

Limitadores en memoria por proceso (admin_refresh y admin_logout, 30 por minuto). No hay aun rutas de administrador de negocio; los permisos se comprueban con guardas probadas en aislamiento. Sin probar contra un panel web real.
