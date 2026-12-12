// Cuentas por número del bot (ADR 0017).
//
// - Un número desconocido es un prospecto; el alta lo vuelve operadora de su
//   propio consultorio (`businessId`). El servidor decide el modo, nunca el modelo.
// - El alta es por chat: el agente arma un borrador validado (`draft`) y la cuenta
//   se activa solo cuando la persona responde «Sí» a ese resumen.
// - `_id` es el mismo `operatorId` opaco de siempre: cola de chat y sesiones no cambian.

export type AccountStatus = "prospecto" | "activa";

/** Desde qué número se les escribe a los pacientes. */
export type PatientChannel = "en-corto" | "propio";

export type AccountProfile = {
  name: string;
  clinic: string;
  specialty?: string;
  /** Centavos. */
  priceMinor: number;
  /** Centavos; 0 = sin anticipo. */
  depositMinor: number;
  clabe: string;
  holder: string;
};

export type Account = {
  operatorId: string;
  phone: string;
  status: AccountStatus;
  businessId?: string;
  lead?: { name?: string; clinic?: string };
  /** Datos del alta ya validados, esperando su «Sí». */
  draft?: AccountProfile;
  profile?: AccountProfile;
  channel?: PatientChannel;
  /** Cuenta de pey para recibir; `pending` hasta que Banxico la active. */
  bank?: {
    peyId?: string;
    status: "por-registrar" | "pendiente" | "activa" | "rechazada";
  };
  createdAt: string;
};

/** Límites de prospectos: protegen el costo del modelo. */
export const PROSPECT_DAILY_MESSAGES = 30;
export const NEW_PROSPECTS_DAILY = 300;
export type ProspectGate = "ok" | "limit";

export interface AccountStore {
  /** Crea el prospecto o cuenta su mensaje del día; "limit" si se pasó. */
  touch(operatorId: string, phone: string, now: Date): Promise<ProspectGate>;
  get(operatorId: string): Promise<Account | null>;
  /** Cuentas activas (para el registro en memoria). */
  active(): Promise<Account[]>;
  saveLead(
    operatorId: string,
    lead: { name?: string; clinic?: string },
  ): Promise<void>;
  /** Guarda (o borra con null) el borrador del alta de un prospecto. */
  saveDraft(operatorId: string, draft: AccountProfile | null): Promise<void>;
  /**
   * Alta atómica: activa al prospecto con su perfil y `businessId` y borra el
   * borrador; null si ya no es prospecto.
   */
  completeSignup(
    operatorId: string,
    profile: AccountProfile,
    businessId: string,
    now: Date,
  ): Promise<Account | null>;
  setChannel(operatorId: string, channel: PatientChannel): Promise<void>;
  setBank(
    operatorId: string,
    bank: NonNullable<Account["bank"]>,
  ): Promise<void>;
  /** Cuentas con CLABE por registrar o pendiente de activar. */
  pendingBanks(): Promise<Account[]>;
}
