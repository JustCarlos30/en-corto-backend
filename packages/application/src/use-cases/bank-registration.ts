import type { Account, AccountBank } from "../ports/account-store.js";
import type {
  BankClaim,
  BankCodiStatus,
  BankRegistrar,
  BankRegistrationStore,
} from "../ports/bank-registration.js";
import { validClabe } from "./accounts.js";

// Registro de la CLABE de la profesional en pey (por-registrar → pendiente →
// activa | rechazada | pendiente-manual). Reglas:
// - Un POST a pey sin respuesta confiable no se reintenta: pey no documenta
//   llave de idempotencia y reintentar podría duplicar la cuenta. Queda
//   `pendiente-manual` para que la plataforma revise en el portal de pey.
// - Solo 429/503 (pey no procesó) se reintentan con backoff exponencial.
// - El sondeo de `pendiente` se espacia con el tiempo y se rinde a los 14 días.
// - Logs con códigos, nunca CLABE, titular ni teléfonos.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Reclamo de un worker; holgado frente a los 8 s de timeout HTTP. */
export const BANK_CLAIM_LEASE_MS = 2 * MINUTE;
/** Reintentos del registro antes de pasarlo a revisión manual. */
export const BANK_REGISTER_MAX_ATTEMPTS = 8;
/** pey promete hasta 5 días hábiles; después de esto se revisa a mano. */
export const BANK_POLL_DEADLINE_MS = 14 * 24 * HOUR;

/** Backoff exponencial de 1 min, tope 6 h. */
export const retryDelay = (attempts: number) =>
  Math.min(MINUTE * 2 ** Math.max(0, attempts - 1), 6 * HOUR);

/** Sondeo: seguido al inicio (a veces activa rápido), luego cada pocas horas. */
export const pollDelay = (sinceRegisteredMs: number) =>
  sinceRegisteredMs < HOUR
    ? 10 * MINUTE
    : sinceRegisteredMs < 24 * HOUR
      ? HOUR
      : 4 * HOUR;

const after = (now: Date, ms: number) =>
  new Date(now.getTime() + ms).toISOString();

/** Estado propio a partir del `codiStatus` de pey. */
function fromCodi(
  codiStatus: BankCodiStatus,
): Extract<AccountBank["status"], "pendiente" | "activa" | "rechazada"> {
  if (codiStatus === "ACTIVE") return "activa";
  if (codiStatus === "ERROR") return "rechazada";
  return "pendiente";
}

/** Siguiente estado del banco reclamado; sin efectos fuera del registrar. */
async function nextBank(
  { account, stale }: BankClaim,
  registrar: BankRegistrar,
  now: Date,
): Promise<AccountBank> {
  const bank = account.bank;
  const stamp = { updatedAt: now.toISOString() };
  // Un reclamo vencido en `registrando`: el worker murió a media petición.
  if (bank.status === "registrando" && stale)
    return { status: "pendiente-manual", reason: "INCIERTO", ...stamp };

  if (bank.status === "registrando") {
    const profile = account.profile;
    if (!profile || !validClabe(profile.clabe))
      return { status: "rechazada", reason: "SIN_CLABE", ...stamp };
    const result = await registrar.register({
      clabe: profile.clabe,
      holder: profile.holder,
      alias: profile.clinic.slice(0, 255),
      entity: "PERSON",
    });
    switch (result.status) {
      case "registered": {
        const status = fromCodi(result.codiStatus);
        return {
          peyId: result.peyId,
          status,
          codiStatus: result.codiStatus,
          ...(status === "rechazada" ? { reason: "CODI_ERROR" } : {}),
          registeredAt: now.toISOString(),
          ...(status === "pendiente"
            ? { nextAt: after(now, pollDelay(0)) }
            : {}),
          ...stamp,
        };
      }
      case "rejected":
        return { status: "rechazada", reason: result.reason, ...stamp };
      case "retry": {
        const attempts = (bank.attempts ?? 0) + 1;
        return attempts >= BANK_REGISTER_MAX_ATTEMPTS
          ? { status: "pendiente-manual", reason: "REINTENTOS", ...stamp }
          : {
              status: "por-registrar",
              reason: result.reason,
              attempts,
              nextAt: after(now, retryDelay(attempts)),
              ...stamp,
            };
      }
      case "unknown":
        return { status: "pendiente-manual", reason: "INCIERTO", ...stamp };
      case "manual":
        return { status: "pendiente-manual", reason: "MANUAL", ...stamp };
    }
  }

  // `pendiente`: sondear a pey hasta que Banxico la active o la rechace.
  if (!bank.peyId)
    return { status: "pendiente-manual", reason: "SIN_ID", ...stamp };
  const registeredAt = bank.registeredAt ?? bank.updatedAt ?? now.toISOString();
  const age = now.getTime() - Date.parse(registeredAt);
  const keep = { peyId: bank.peyId, registeredAt };
  const result = await registrar.lookup(bank.peyId);
  if (result.status === "not_found")
    return {
      ...keep,
      status: "pendiente-manual",
      reason: "NO_ENCONTRADA",
      ...stamp,
    };
  if (result.status === "found") {
    const status = fromCodi(result.codiStatus);
    if (status !== "pendiente")
      return {
        ...keep,
        status,
        codiStatus: result.codiStatus,
        ...(status === "rechazada"
          ? { reason: result.reason ?? "CODI_ERROR" }
          : {}),
        ...stamp,
      };
  }
  if (age >= BANK_POLL_DEADLINE_MS)
    return {
      ...keep,
      status: "pendiente-manual",
      reason: "SIN_ACTIVAR",
      ...(result.status === "found" ? { codiStatus: result.codiStatus } : {}),
      ...stamp,
    };
  if (result.status === "retry") {
    const attempts = (bank.attempts ?? 0) + 1;
    return {
      ...keep,
      status: "pendiente",
      ...(bank.codiStatus ? { codiStatus: bank.codiStatus } : {}),
      reason: result.reason,
      attempts,
      nextAt: after(now, Math.max(retryDelay(attempts), pollDelay(age))),
      ...stamp,
    };
  }
  return {
    ...keep,
    status: "pendiente",
    codiStatus: result.codiStatus,
    nextAt: after(now, pollDelay(age)),
    ...stamp,
  };
}

/**
 * Procesa un registro pendiente: reclama, habla con pey y guarda el nuevo
 * estado. true si había trabajo (el bucle puede seguir en el mismo turno).
 */
export async function processNextBankRegistration(deps: {
  store: BankRegistrationStore;
  registrar: BankRegistrar;
  now: Date;
  log?: (line: string) => void;
  /**
   * Avisa a la app que cambió el estado (`bank.updated` en el outbox). Solo
   * si se guardó y el estado es otro; un fallo aquí no deshace el registro.
   */
  announce?: (account: Account, bank: AccountBank) => Promise<void>;
}): Promise<boolean> {
  const claimed = await deps.store.claimBank(deps.now, BANK_CLAIM_LEASE_MS);
  if (!claimed) return false;
  const { account, claim } = claimed;
  let bank: AccountBank;
  try {
    bank = await nextBank(claimed, deps.registrar, deps.now);
  } catch {
    // Error propio (no de pey): el reclamo vence y se reintenta o se marca
    // incierto si ya estaba registrando.
    deps.log?.("registro de banco: error interno");
    return true;
  }
  const saved = await deps.store.finishBank(account.operatorId, claim, bank, {
    clabe: account.profile?.clabe ?? "",
    holder: account.profile?.holder ?? "",
  });
  // `registrando` (lo puso el reclamo) nunca se anuncia; sí su resultado.
  if (saved && deps.announce && bank.status !== account.bank.status)
    await deps.announce(account, bank).catch(() => {
      deps.log?.("registro de banco: no se pudo avisar a la app");
    });
  // Solo el ID opaco de la operadora y códigos; nada de CLABE ni nombres.
  deps.log?.(
    `registro de banco ${account.operatorId}: ${account.bank.status} → ${bank.status}${bank.reason ? ` (${bank.reason})` : ""}${saved ? "" : " [descartado: cambió la CLABE]"}`,
  );
  return true;
}

/**
 * Cuenta de pey a la que deben ir los cobros de esa cuenta; undefined mientras
 * no esté activa (cobra la cuenta de la plataforma, como hasta ahora).
 */
export function receivingBankAccount(
  account: Pick<Account, "status" | "bank"> | null | undefined,
): string | undefined {
  return account?.status === "activa" &&
    account.bank?.status === "activa" &&
    account.bank.peyId
    ? account.bank.peyId
    : undefined;
}

/**
 * Registrar sin API de alta: la plataforma registra la CLABE a mano en el
 * portal de pey y escribe `bank.peyId` + `status: "pendiente"`; desde ahí el
 * sondeo usa `lookup` (el de pey si hay API key) hasta que quede activa.
 */
export function createManualBankRegistrar(
  lookup?: BankRegistrar["lookup"],
): BankRegistrar {
  return {
    register: async () => ({ status: "manual" }),
    lookup: lookup ?? (async () => ({ status: "retry", reason: "MANUAL" })),
  };
}
