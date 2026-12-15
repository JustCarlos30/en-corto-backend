import type {
  AccountProfileWriter,
  AccountStore,
  AssistantStore,
  BankRegistrationStore,
  BankRetryWriter,
  BusinessAuthStore,
  ChargeRequestQueue,
  ChargeRequestWorker,
  ConnectionCloseQueue,
  ConnectionReturnStore,
  ConnectionStore,
  EventOutbox,
  OperatorChatStore,
  PatientDirectory,
  PatientInbox,
  PatientWindow,
  PaymentHistory,
  PaymentStore,
  SoulStore,
  TemplateStore,
  TestMode,
  TestReplyStore,
  WebLoginStore,
} from "@encorto/application";
import { openBankRegistrationStore } from "./accounts/bank-registration.js";
import { accountProfileWriter } from "./accounts/profile.js";
import { openAccountStore } from "./accounts/store.js";
import { type AppStores, appStores } from "./app/index.js";
import { type AppChatStores, openAppChat } from "./chat/index.js";
import { openEventOutbox } from "./events/outbox.js";
import { createTemplateClient } from "./live-mongo.js";
import { openPatientInbox, openPatientWindow } from "./patient-inbox.js";
import { OPEN_STEPS } from "./payments/flow.js";
import { scopedStores } from "./scoped-stores.js";
import { templateJobs } from "./templates/indexes.js";
import { templateStore } from "./templates/store.js";
import { openWebLoginStore } from "./web-login/store.js";

type Tenant = { businessId: string; mode: TestMode };
/** Lo que un aviso de pago dice de su cobro; solo sirve para buscarlo. */
type ChargeRef = {
  transactionId: string;
  chargeId?: string;
  codiQrId?: string;
};

// Punto de entrada del adaptador: conecta, prepara índices y expone los stores.
export async function connectTemplateStore(
  uri: string,
  tenant?: Tenant,
): Promise<
  {
    store: TemplateStore;
    openReplyStore: () => Promise<TestReplyStore>;
    openBusinessAuthStore: () => Promise<BusinessAuthStore>;
    openOperatorChatStore: () => Promise<OperatorChatStore>;
    close: () => Promise<void>;
    openPaymentStore: () => Promise<PaymentStore>;
    openAssistantStore: () => Promise<AssistantStore>;
    openConnectionStore: () => Promise<
      ConnectionStore & ConnectionCloseQueue & ConnectionReturnStore
    >;
    /** Memoria del negocio para el panel: lee y olvida, nada más. */
    openBusinessMemory: () => Promise<
      Pick<AssistantStore, "recall" | "forget">
    >;
    /** Alma del equipo del consultorio de la plataforma (D18). */
    openBusinessSoul: () => Promise<SoulStore>;
    /** Cuentas por número del bot (ADR 0017). */
    openAccountStore: () => Promise<AccountStore>;
    /** Identidades Google para entrar a la web (ADR 0020), a nivel plataforma. */
    openWebLoginStore: () => Promise<WebLoginStore>;
    /**
     * Consultorio dueño del cobro de un aviso de pago (ADR 0017); undefined si no
     * existe. El aviso entra a la cola de ese consultorio, no a la de la plataforma.
     */
    chargeOwner: (event: ChargeRef) => Promise<string | undefined>;
    /**
     * Consultorio y operadora dueños del cobro de un aviso de pago, leídos del
     * cobro guardado (nunca del aviso); undefined si no existe.
     */
    chargeAccount: (
      event: ChargeRef,
    ) => Promise<{ businessId: string; operatorId: string } | undefined>;
    /** Datos de un consultorio dado de alta; memoizado por id. */
    forBusiness: (businessId: string) => ReturnType<typeof scopedStores>;
    /**
     * Consultorio con una cita abierta para ese teléfono (10 dígitos) en el
     * flujo del paciente; undefined si no hay.
     */
    patientOwner: (phone: string) => Promise<string | undefined>;
    /**
     * Consultorio donde ese teléfono (10 dígitos) está dado de alta como
     * paciente, con o sin permiso; si está en varios, el de la ficha más
     * reciente. Solo para abrir la ventana de 24 h; undefined si no hay.
     */
    patientBusiness: (phone: string) => Promise<string | undefined>;
    /** Mensajes de pacientes por atender (de todos los consultorios). */
    openPatientInbox: () => Promise<PatientInbox>;
    /**
     * Ventana de 24 h de WhatsApp con los pacientes de un consultorio (pasos
     * `Mensaje` y aviso al mover una cita). Abre al primer uso; si no puede
     * leer `patient_inbox`, la ventana cuenta como cerrada.
     */
    patientWindow: (businessId: string) => PatientWindow;
    /** BAJA en todos los consultorios que tengan ese teléfono. */
    optOutEverywhere: (phone: string, now: Date) => Promise<void>;
    /** Outbox de eventos de la app, de todos los consultorios (D4). */
    openEventOutbox: () => Promise<EventOutbox>;
    /** Chat de la app: historial durable, cola canal `app` y planes (D6). */
    openAppChat: () => Promise<AppChatStores>;
    /** Cuentas con edición de perfil (API v1, PATCH /me). */
    openAccountProfiles: () => Promise<
      AccountStore & AccountProfileWriter & BankRetryWriter
    >;
    /** Pacientes con id opaco del consultorio de la plataforma (API v1). */
    openPatientDirectory: () => Promise<PatientDirectory>;
    /** Pagos verificados del consultorio de la plataforma (API v1). */
    openPaymentHistory: () => Promise<PaymentHistory>;
    /** Pedidos de la app sobre cobros (cancelar), de la plataforma (API v1). */
    openChargeRequests: () => Promise<ChargeRequestQueue & ChargeRequestWorker>;
    /** Cola del registro de CLABE en pey, sobre las mismas cuentas. */
    openBankRegistrationStore: () => Promise<BankRegistrationStore>;
  } & AppStores
> {
  // Snapshot server configuration: later caller mutations cannot change scope.
  const configuredTenant = tenant
    ? { businessId: tenant.businessId, mode: tenant.mode }
    : undefined;
  if (
    configuredTenant &&
    (typeof configuredTenant.businessId !== "string" ||
      configuredTenant.businessId.length === 0 ||
      !["preview", "live"].includes(configuredTenant.mode))
  ) {
    throw new Error("Invalid business scope");
  }
  // Validate live configuration before any DNS resolution or connection.
  const client = createTemplateClient(uri, configuredTenant?.mode === "live");
  try {
    await client.connect();
    const db = client.db();
    const collection = await templateJobs(db, configuredTenant);
    const tenants = new Map<string, ReturnType<typeof scopedStores>>();
    let accounts: Promise<AccountStore> | undefined;
    let banks: Promise<BankRegistrationStore> | undefined;
    let webLogin: Promise<WebLoginStore> | undefined;
    let patientInbox: Promise<PatientInbox> | undefined;
    const windows = new Map<string, Promise<PatientWindow>>();
    let outbox: Promise<EventOutbox> | undefined;
    let appChat: Promise<AppChatStores> | undefined;
    // Cobro de un aviso de pago en cualquier consultorio: por transactionId,
    // por nuestro chargeId o, en QR, por el IDC que guardamos al crearlo.
    const chargeOf = async (event: ChargeRef) => {
      if (!configuredTenant) return undefined;
      const or: Record<string, string>[] = [
        { transactionId: event.transactionId },
      ];
      if (event.chargeId) or.push({ id: event.chargeId });
      if (event.codiQrId) or.push({ payMethod: "qr", codiId: event.codiQrId });
      const doc = await db
        .collection<{ businessId: string; operatorId: string }>(
          "payment_charges",
        )
        .findOne(
          { mode: configuredTenant.mode, $or: or },
          {
            projection: { _id: 0, businessId: 1, operatorId: 1 },
          },
        );
      return doc ?? undefined;
    };
    const openAccounts = () => {
      if (!configuredTenant) throw new Error("Business required");
      accounts ??= openAccountStore(db, configuredTenant.mode).catch(
        (error: unknown) => {
          accounts = undefined;
          throw error;
        },
      );
      return accounts;
    };
    return {
      ...scopedStores(db, configuredTenant),
      ...appStores(db, configuredTenant),
      openAccountStore: openAccounts,
      openAccountProfiles: async () => {
        const store = await openAccounts();
        return {
          ...store,
          ...accountProfileWriter(
            db,
            (configuredTenant as Tenant).mode,
            store.get,
          ),
        };
      },
      openBankRegistrationStore: () => {
        if (!configuredTenant) throw new Error("Business required");
        banks ??= openBankRegistrationStore(db, configuredTenant.mode).catch(
          (error: unknown) => {
            banks = undefined;
            throw error;
          },
        );
        return banks;
      },
      openWebLoginStore: () => {
        if (!configuredTenant)
          return Promise.reject(new Error("Business required"));
        webLogin ??= openWebLoginStore(db, configuredTenant).catch(
          (error: unknown) => {
            webLogin = undefined;
            throw error;
          },
        );
        return webLogin;
      },
      openAppChat: () => {
        if (!configuredTenant)
          return Promise.reject(new Error("Business required"));
        appChat ??= openAppChat(db, configuredTenant).catch(
          (error: unknown) => {
            appChat = undefined;
            throw error;
          },
        );
        return appChat;
      },
      chargeOwner: async (event) => (await chargeOf(event))?.businessId,
      chargeAccount: async (event) => {
        const doc = await chargeOf(event);
        return doc &&
          typeof doc.businessId === "string" &&
          typeof doc.operatorId === "string"
          ? { businessId: doc.businessId, operatorId: doc.operatorId }
          : undefined;
      },
      patientOwner: async (phone) => {
        if (!configuredTenant || !/^\d{10}$/.test(phone)) return undefined;
        const doc = await db
          .collection<{ businessId: string }>("payment_charges")
          .findOne(
            {
              mode: configuredTenant.mode,
              "patient.phone": phone,
              "flow.step": OPEN_STEPS,
            },
            {
              sort: { "flow.updatedAt": -1 },
              projection: { _id: 0, businessId: 1 },
            },
          );
        return doc?.businessId;
      },
      patientBusiness: async (phone) => {
        if (!configuredTenant || !/^\d{10}$/.test(phone)) return undefined;
        // Mismo FIND en payment_patients que ya tiene el api (sin permisos
        // nuevos en Atlas); el índice { mode, phone } lo crea el store de pagos.
        const doc = await db
          .collection<{ businessId: string }>("payment_patients")
          .findOne(
            { mode: configuredTenant.mode, phone },
            {
              sort: { updatedAt: -1 },
              projection: { _id: 0, businessId: 1 },
            },
          );
        return typeof doc?.businessId === "string" ? doc.businessId : undefined;
      },
      openPatientInbox: () => {
        if (!configuredTenant) throw new Error("Business required");
        patientInbox ??= openPatientInbox(db, configuredTenant.mode).catch(
          (error: unknown) => {
            patientInbox = undefined;
            throw error;
          },
        );
        return patientInbox;
      },
      patientWindow: (businessId) => ({
        async lastInbound(phone) {
          if (!configuredTenant) return null;
          let open = windows.get(businessId);
          if (!open) {
            open = openPatientWindow(db, configuredTenant.mode, businessId);
            open.catch(() => windows.delete(businessId));
            windows.set(businessId, open);
          }
          // Sin poder leer: cerrada (nunca se adivina que está abierta).
          return open.then((w) => w.lastInbound(phone)).catch(() => null);
        },
      }),
      openEventOutbox: () => {
        if (!configuredTenant)
          return Promise.reject(new Error("Business required"));
        outbox ??= openEventOutbox(db, configuredTenant.mode).catch(
          (error: unknown) => {
            outbox = undefined;
            throw error;
          },
        );
        return outbox;
      },
      optOutEverywhere: async (phone, now) => {
        if (!configuredTenant || !/^\d{10}$/.test(phone)) return;
        // Solo retira el permiso: la API no escribe cobros (rol mínimo en
        // Atlas). El worker cierra la conversación al ver que no hay permiso.
        await db
          .collection("payment_patients")
          .updateMany(
            { mode: configuredTenant.mode, phone },
            { $set: { consent: false, reminders: false, updatedAt: now } },
            { writeConcern: { w: "majority" } },
          );
      },
      forBusiness: (businessId) => {
        if (!configuredTenant || !/^c[0-9a-f]{20}$/.test(businessId))
          throw new Error("Invalid business scope");
        let stores = tenants.get(businessId);
        if (!stores) {
          stores = scopedStores(db, {
            businessId,
            mode: configuredTenant.mode,
          });
          tenants.set(businessId, stores);
        }
        return stores;
      },
      store: templateStore(collection, configuredTenant),
      close: () => client.close(),
    };
  } catch {
    await client.close().catch(() => undefined);
    // Driver errors may contain the connection URI/credentials.
    throw new Error("Could not initialize template store");
  }
}
