/** Permission names of the contract that apply to administrators. */
export const ADMIN_PERMISSIONS = [
  'AUTH_ADMIN',
  'ADMIN_MANAGE',
  'ADMIN_PRIVACY',
  'ADMIN_AUDIT_READ',
] as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

/**
 * The three predefined administrators are the only administrators and share
 * one role, so every enabled administrator holds every administrator
 * permission. The check is still explicit per route so that a narrower role
 * can be introduced without touching the routes.
 */
export function permissionsOfAdministrator(): readonly AdminPermission[] {
  return ADMIN_PERMISSIONS;
}

export function hasAdminPermission(
  granted: readonly AdminPermission[],
  required: AdminPermission,
): boolean {
  return granted.includes(required);
}
