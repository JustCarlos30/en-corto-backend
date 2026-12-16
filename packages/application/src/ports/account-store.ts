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
  /** Centavos; 0 = sin anticipo fijo (o se usa `depositPercent`). */
  depositMinor: number;
  /**
   * Anticipo como % del total de cada cobro, entero de 0 a 90 (D27). A lo
   * más uno de `depositMinor` y `depositPercent` es mayor que 0. Ausente = 0.
   */
  depositPercent?: number;
  clabe: string;
  holder: string;
};

/**
 * Registro de la CLABE en pey (`POST /bank-account`):
 * - `por-registrar`: alta nueva o CLABE cambiada; el worker la manda a pey.
 * - `registrando`: un worker la reclamó y está hablando con pey.
 * - `pendiente`: pey ya tiene la cuenta; esperamos que Banxico la active.
 * - `activa`: `codiStatus: ACTIVE`; los cobros nuevos van a esta cuenta.
 * - `rechazada`: pey la rechazó (CLABE inválida, banco sin CoDi…); ver `reason`.
 * - `pendiente-manual`: sin registro automático o con resultado incierto; la
 *   plataforma la revisa a mano. Mientras no esté `activa`, cobra la plataforma.
 */
export type BankStatus =
  | "por-registrar"
  | "registrando"
  | "pendiente"
  | "activa"
  | "rechazada"
  | "pendiente-manual";

export type AccountBank = {
  /** ID (ULID) de la cuenta en pey; se usa como `bankAccountId` al cobrar. */
  peyId?: string;
  status: BankStatus;
  /** Estado CoDi tal como lo reporta pey. */
  codiStatus?: "PENDING" | "PROCESSING" | "ACTIVE" | "ERROR";
  /** Código corto del motivo (p. ej. `INVALID_CLABE`); nunca CLABE ni nombres. */
  reason?: string;
  /** Intentos fallidos seguidos (reintentos o consultas). */
  attempts?: number;
  /** ISO: no reclamar antes de esta hora (backoff y sondeo). */
  nextAt?: string;
  /** ISO: cuándo pey aceptó el registro (límite del sondeo). */
  registeredAt?: string;
  /** ISO: última vez que cambió el registro. */
  updatedAt?: string;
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
  /** Cuenta de pey para recibir; ver `BankStatus` y bank-registration.ts. */
  bank?: AccountBank;
  /**
   * El último login con Google de esta cuenta trajo un correo verificado de
   * PLATFORM_CLABE_OWNER_EMAILS: puede usar la CLABE reservada de la
   * plataforma (D22). Solo el indicador; el correo no se guarda.
   */
  platformClabeOwner?: true;
  /** Ajustes de la cuenta que no son del perfil del alta (D30). */
  settings?: AccountSettings;
  /**
   * D36: gasto estimado de la demo (modelo + plantillas), en micro-dólares
   * enteros. Lo suma el worker; ausente = 0.
   */
  demoSpendMicros?: number;
  createdAt: string;
};

/** Horas antes de la cita para avisar de una cita sin confirmar; 0 = apagado. */
export type UnconfirmedAlertHours = 0 | 1 | 2 | 3;

export type AccountSettings = {
  /**
   * D30: avisarle cuando una cita siga sin confirmar N horas antes. Ausente =
   * aún no decide (apagado). Lo escriben el api (`PATCH /v1/me`) y el worker
   * (un `Recuerda Citas sin confirmar | …` aprobado).
   */
  unconfirmedAlertHours?: UnconfirmedAlertHours;
  /** D30: cuándo el equipo le ofreció el aviso (una sola vez por cuenta). */
  unconfirmedOfferAt?: string;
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
   * borrador; null si ya no es prospecto. `bank` por omisión es
   * `{ status: "por-registrar" }`. `clabe_taken` si otra cuenta activa ganó
   * esa CLABE entre la revisión y la escritura (índice único, D22).
   */
  completeSignup(
    operatorId: string,
    profile: AccountProfile,
    businessId: string,
    now: Date,
    bank?: AccountBank,
  ): Promise<Account | null | "clabe_taken">;
  /** ¿Otra cuenta activa (no `operatorId`) ya tiene esta CLABE? (D22) */
  clabeInUse(clabe: string, operatorId: string): Promise<boolean>;
  /**
   * Marca (o desmarca) la cuenta como dueña de la CLABE reservada de la
   * plataforma; lo decide el login con el correo verificado de Google (D22).
   */
  setPlatformClabeOwner(operatorId: string, owner: boolean): Promise<void>;
  setChannel(operatorId: string, channel: PatientChannel): Promise<void>;
  setBank(
    operatorId: string,
    bank: NonNullable<Account["bank"]>,
  ): Promise<void>;
  /** Cuentas con CLABE por registrar o pendiente de activar. */
  pendingBanks(): Promise<Account[]>;
  /**
   * Cambia solo el anticipo habitual de una cuenta activa con perfil (fijo o
   * en %, el otro queda en 0). Lo escribe el worker al ejecutar un `Recuerda
   * Anticipo | …` aprobado (D27). false si la cuenta no está activa.
   */
  setDeposit?(
    operatorId: string,
    deposit: { depositMinor: number; depositPercent: number },
    now: Date,
  ): Promise<boolean>;
  /**
   * D30: reclama la oferta del aviso de citas sin confirmar (una sola vez por
   * cuenta activa): true solo si nunca se ofreció ni ella lo decidió ya.
   */
  claimUnconfirmedOffer?(operatorId: string, now: Date): Promise<boolean>;
  /** D30: cambia solo `settings.unconfirmedAlertHours` de una cuenta activa. */
  setUnconfirmedAlert?(
    operatorId: string,
    hours: UnconfirmedAlertHours,
    now: Date,
  ): Promise<boolean>;
  /**
   * D36: suma `micros` (entero > 0) al gasto de la demo de una cuenta que ya
   * existe (nunca crea una) y devuelve la cuenta ya sumada; null si no hay
   * cuenta (p. ej. una operadora fija).
   */
  addDemoSpend?(
    operatorId: string,
    micros: number,
    now: Date,
  ): Promise<Account | null>;
}
