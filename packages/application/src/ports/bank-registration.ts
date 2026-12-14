import type { Account, AccountBank } from "./account-store.js";

// Registro de la CLABE de la profesional en pey para que los cobros CoDi le
// lleguen directo. pey la registra con Banxico y tarda hasta 5 días hábiles.

export type BankCodiStatus = NonNullable<AccountBank["codiStatus"]>;

/** Lo que se le manda al proveedor. Datos personales: no van a logs. */
export type BankRegistration = {
  clabe: string;
  /** Titular legal de la cuenta. */
  holder: string;
  /** Alias visible en el portal de pey (nombre del consultorio). */
  alias: string;
  entity: "PERSON" | "BUSINESS";
};

export type BankRegisterResult =
  /** pey creó la cuenta; trae su ID y el estado CoDi inicial. */
  | { status: "registered"; peyId: string; codiStatus: BankCodiStatus }
  /** Rechazo definitivo (4xx de validación); `reason` es un código corto. */
  | { status: "rejected"; reason: string }
  /** pey no procesó la petición (429, 503): se puede reintentar sin duplicar. */
  | { status: "retry"; reason: string }
  /** Sin respuesta confiable: pudo crearse. No se reintenta solo. */
  | { status: "unknown" }
  /** Adaptador manual: la plataforma la registra a mano. */
  | { status: "manual" };

export type BankLookupResult =
  | { status: "found"; codiStatus: BankCodiStatus; reason?: string }
  | { status: "not_found" }
  | { status: "retry"; reason: string };

/** Puerto hacia el proveedor que registra y consulta cuentas receptoras. */
export interface BankRegistrar {
  register(input: BankRegistration): Promise<BankRegisterResult>;
  lookup(peyId: string): Promise<BankLookupResult>;
}

/** Cuenta reclamada por un worker; `claim` protege la escritura final. */
export type BankClaim = {
  account: Account & { bank: AccountBank };
  claim: string;
  /**
   * Ya estaba `registrando` con el reclamo vencido: otro worker murió a media
   * petición y no sabemos si pey creó la cuenta.
   */
  stale: boolean;
};

/**
 * Cola de registros sobre el almacén de cuentas. El reclamo es atómico: dos
 * workers nunca mandan la misma CLABE a pey a la vez.
 */
export interface BankRegistrationStore {
  /**
   * Reclama una cuenta activa con banco `por-registrar` o `pendiente` cuyo
   * `nextAt` ya pasó, o una `registrando` con reclamo vencido. Las
   * `por-registrar` pasan a `registrando` en el mismo paso. null si no hay.
   */
  claimBank(now: Date, leaseMs: number): Promise<BankClaim | null>;
  /**
   * Escribe el resultado solo si el reclamo sigue vigente **y** la cuenta
   * todavía tiene la CLABE y el titular que se registraron. Si la API los
   * cambió mientras tanto (PATCH /v1/me o `setBank`), no hace nada: el
   * resultado de la CLABE vieja nunca pisa el registro de la nueva.
   */
  finishBank(
    operatorId: string,
    claim: string,
    bank: AccountBank,
    registered: { clabe: string; holder: string },
  ): Promise<boolean>;
}
