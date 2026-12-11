import type { PanelTenant } from "./http/types.js";

/**
 * Qué consultorio ve cada sesión del panel (ADR 0020):
 * - operadora fija (sin `businessId` propio) → el de la plataforma;
 * - cuenta propia activa → solo el suyo, abierto una vez y reutilizado;
 * - cualquier otra → nada (la sesión no da acceso).
 * Nunca se mezclan: la llave es el `businessId` del registro, no algo que
 * mande el navegador.
 */
export function createPanelTenants(d: {
  platform: PanelTenant;
  platformBusinessId: string;
  /** Registro de operadoras: fijas y cuentas activas (ADR 0017). */
  has: (operatorId: string) => boolean;
  /** Consultorio propio de una cuenta; undefined para las fijas. */
  businessOf: (operatorId: string) => string | undefined;
  /** Abre los stores de un consultorio (cuenta propia). */
  open: (businessId: string) => Promise<PanelTenant>;
}): (operatorId: string) => Promise<PanelTenant | null> {
  const tenants = new Map<string, Promise<PanelTenant>>();
  return async (operatorId) => {
    if (!d.has(operatorId)) return null;
    const businessId = d.businessOf(operatorId);
    if (!businessId || businessId === d.platformBusinessId) return d.platform;
    let tenant = tenants.get(businessId);
    if (!tenant) {
      tenant = d.open(businessId);
      // Un fallo al abrir (p. ej. Mongo) se reintenta en la siguiente petición.
      tenant.catch(() => tenants.delete(businessId));
      tenants.set(businessId, tenant);
    }
    return tenant;
  };
}
