// Composición de /v1 para pacientes, pagos, perfil, memoria, alma y conexiones.
// Cada consultorio abre sus stores con `forBusiness(businessId)`; el de la
// plataforma (operadoras fijas) usa los stores de la plataforma, igual que el
// panel (ADR 0020). El businessId siempre sale del registro de operadoras.
import type {
  AppProfileStore,
  ConnectionCloseQueue,
  ConnectionReturnStore,
  ConnectionStore,
  PanelMemoryStore,
  PatientDirectory,
  PaymentHistory,
  PaymentStore,
  SoulStore,
  TestMode,
} from "@encorto/application";
import type { readApiConfig } from "@encorto/config";
import {
  createAppConnections,
  createPanelConnections,
} from "../../../connections.js";
import { oauthBinding } from "../../routes/connections.js";
import type { PanelTenant } from "../../types.js";
import type { ConnectionsDeps } from "../routes/connections.js";
import type { MeDeps } from "../routes/me.js";
import type { MemoryDeps } from "../routes/memory.js";
import type { PatientsDeps } from "../routes/patients.js";
import type { PaymentsDeps } from "../routes/payments.js";
import type { SoulDeps } from "../routes/soul.js";
import { readOnlyPayments } from "./plans.js";

type ConnectionsConfig = NonNullable<
  ReturnType<typeof readApiConfig>["connections"]
>;

/** Lo que abre un consultorio (`mongo` o `mongo.forBusiness(id)`). */
export type ScopedOpeners = {
  openPaymentStore(): Promise<PaymentStore>;
  openPatientDirectory(): Promise<PatientDirectory>;
  openPaymentHistory(): Promise<PaymentHistory>;
  openBusinessMemory(): Promise<PanelMemoryStore>;
  openConnectionStore(): Promise<ConnectionStore & ConnectionCloseQueue>;
  openBusinessSoul(): Promise<SoulStore>;
};

type TenantStores = {
  store: PaymentStore;
  directory: PatientDirectory;
  history: PaymentHistory;
  memory?: PanelMemoryStore;
  soul?: SoulStore;
  connections?: NonNullable<PanelTenant["connections"]>;
};

export type V1ResourceDeps = {
  patients: PatientsDeps;
  payments: PaymentsDeps;
  me: MeDeps;
  memory: MemoryDeps;
  soul: SoulDeps;
  connections: ConnectionsDeps;
};

export function composeV1Resources(d: {
  platformBusinessId: string;
  /** Stores del consultorio de la plataforma (el `mongo` de main.ts). */
  platform: ScopedOpeners;
  /** `mongo.forBusiness`: stores de una cuenta propia. */
  forBusiness: (businessId: string) => ScopedOpeners;
  /** Origen público (`business.origin`), para la cookie de vínculo OAuth. */
  origin: string;
  /** `mongo.openAccountProfiles()` cuando hay cuentas (ADR 0017). */
  accounts?: AppProfileStore;
  /** Conexiones OAuth: config y solicitudes de la plataforma (`requests`). */
  connections?: {
    config: ConnectionsConfig;
    requests: ConnectionStore & ConnectionReturnStore;
  };
  /** Modo de prueba (las conexiones con bearer guardan con este modo). */
  mode: TestMode;
}): V1ResourceDeps {
  const tenants = new Map<string, Promise<TenantStores>>();
  const openTenant = async (businessId: string): Promise<TenantStores> => {
    const platform = businessId === d.platformBusinessId;
    const stores = platform ? d.platform : d.forBusiness(businessId);
    const [store, directory, history, memory, soul, own] = await Promise.all([
      stores.openPaymentStore(),
      stores.openPatientDirectory(),
      stores.openPaymentHistory(),
      // Sin permisos en Atlas la memoria queda «no disponible», como el panel.
      stores.openBusinessMemory().catch(() => undefined),
      // Alma del equipo (D18): no crea índices; sin abrir, «no disponible».
      stores.openBusinessSoul().catch(() => undefined),
      d.connections ? stores.openConnectionStore() : undefined,
    ]);
    return {
      // Solo lecturas y altas de pacientes (payment_patients): el api nunca
      // escribe payment_charges (DECISIONS.md, D11).
      store: readOnlyPayments(store, ["savePatient"]),
      directory,
      history,
      ...(memory ? { memory } : {}),
      ...(soul ? { soul } : {}),
      ...(d.connections && own
        ? {
            // Las solicitudes de un uso viven en la plataforma, donde las
            // completa /oauth/callback; la conexión queda en su consultorio.
            connections: platform
              ? createPanelConnections(d.connections.config, own, d.origin)
              : createPanelConnections(
                  d.connections.config,
                  own,
                  d.origin,
                  d.connections.requests,
                ),
          }
        : {}),
    };
  };
  const tenant = (businessId: string) => {
    let found = tenants.get(businessId);
    if (!found) {
      found = openTenant(businessId);
      // Un fallo al abrir (p. ej. Mongo) se reintenta en la siguiente petición.
      found.catch(() => tenants.delete(businessId));
      tenants.set(businessId, found);
    }
    return found;
  };
  const { bindingCookie } = oauthBinding(d.origin);
  // Conectar con bearer desde la app y el dashboard (DECISIONS.md, D8): las
  // mismas solicitudes de la plataforma que completa /oauth/callback. No abre
  // nada al componer: un store que falle aquí no tumba /v1.
  const app = d.connections
    ? createAppConnections({
        config: d.connections.config,
        requests: d.connections.requests,
        origin: d.origin,
        mode: d.mode,
        platformBusinessId: d.platformBusinessId,
        openOwn: (id) => d.forBusiness(id).openConnectionStore(),
      })
    : undefined;
  return {
    patients: {
      open: async (businessId) => {
        const t = await tenant(businessId);
        return { store: t.store, directory: t.directory };
      },
    },
    payments: {
      open: async (businessId) => (await tenant(businessId)).history,
    },
    me: d.accounts ? { accounts: d.accounts } : {},
    memory: { open: async (businessId) => (await tenant(businessId)).memory },
    soul: { open: async (businessId) => (await tenant(businessId)).soul },
    connections: {
      open: async (businessId) => (await tenant(businessId)).connections,
      bindingCookie,
      ...(app ? { app } : {}),
    },
  };
}
