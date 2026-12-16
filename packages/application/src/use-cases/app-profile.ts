// API v1: perfil de la operadora. Misma validación que el alta (`parseSignup`,
// con dígito verificador de la CLABE). La CLABE nunca sale completa.
import type {
  AccountProfileWriter,
  BankRetryWriter,
} from "../ports/account-profile.js";
import type {
  Account,
  AccountBank,
  AccountProfile,
  AccountStore,
  UnconfirmedAlertHours,
} from "../ports/account-store.js";
import { DEPOSIT_PERCENT_MESSAGE, parseSignup } from "./accounts.js";
import { receivingBankAccount } from "./bank-registration.js";
import {
  clabeSha256,
  clabeVerdict,
  type PlatformClabe,
  platformBank,
} from "./clabe-owner.js";
import { type DemoBudgetConfig, demoStatus } from "./demo-budget.js";
import { normalizePhone } from "./panel.js";
import {
  isUnconfirmedHours,
  UNCONFIRMED_HOURS_MESSAGE,
} from "./unconfirmed-alerts.js";

/** `retryBank` es opcional: sin él, `POST /v1/me/bank/retry` responde 501. */
export type AppProfileStore = Pick<AccountStore, "get" | "clabeInUse"> &
  Partial<Pick<AccountStore, "setUnconfirmedAlert">> &
  AccountProfileWriter &
  Partial<BankRetryWriter>;

/** Motivo de rechazo en palabras de la operadora; el código queda en `reason`. */
function rejectedMessage(reason: string | undefined): string {
  if (reason === "SIN_CLABE" || reason === "INVALID_CLABE")
    return "La CLABE no es válida. Revísala en tu perfil y guárdala de nuevo.";
  if (reason === "CODI_ERROR")
    return "Banxico no activó CoDi en esta cuenta. Revisa que la CLABE y el titular coincidan con tu banco y vuelve a intentar.";
  return "pey no aceptó el registro de tu CLABE. Revisa la CLABE y el titular, o vuelve a intentar.";
}

const BANK_MESSAGES: Record<
  Exclude<AccountBank["status"], "rechazada">,
  string
> = {
  "por-registrar": "Tu CLABE está en fila para registrarse con pey.",
  registrando: "Estamos registrando tu CLABE con pey.",
  pendiente:
    "pey ya registró tu CLABE; Banxico la activa en hasta 5 días hábiles. Mientras, tus cobros llegan a la cuenta de En Corto.",
  activa: "Tu CLABE está activa: los cobros CoDi te llegan directo.",
  "pendiente-manual":
    "Estamos revisando tu registro a mano; te avisamos cuando quede. Mientras, tus cobros llegan a la cuenta de En Corto.",
};

/**
 * `Me.bank`: estado, motivo (código y frase para mostrar) y si se puede
 * reintentar desde la app (`POST /v1/me/bank/retry`). Nunca CLABE ni nombres.
 */
export function appBank(bank: AccountBank | undefined) {
  const status = bank?.status ?? "por-registrar";
  return {
    status,
    ...(bank?.codiStatus ? { codiStatus: bank.codiStatus } : {}),
    ...(bank?.reason &&
    (status === "rechazada" || status === "pendiente-manual")
      ? { reason: bank.reason }
      : {}),
    ...(bank?.updatedAt ? { updatedAt: bank.updatedAt } : {}),
    message:
      status === "rechazada"
        ? rejectedMessage(bank?.reason)
        : BANK_MESSAGES[status],
    canRetry: status === "rechazada",
  };
}

/** «•••• 1234»: solo los últimos 4 dígitos. */
export const maskClabe = (clabe: string) => `•••• ${clabe.slice(-4)}`;

/**
 * Perfil para `GET /v1/me`. Una operadora fija (de la plataforma, sin cuenta
 * propia) no tiene perfil ni cuenta de pey: esos bloques no aparecen.
 */
export function appMe(
  caller: { operatorId: string; businessId: string; phone: string },
  account: Account | null,
  /**
   * Cómo le llega la invitación al cliente (D26): `template` con una
   * plantilla de invitación configurada; `window` si el cliente debe escribir
   * primero (ventana de 24 h).
   */
  clientChannel: "template" | "window" = "window",
  /** BANK_ROUTING=required: sin CLABE activa en pey no hay cobros. */
  options: {
    requireOwnAccount?: boolean;
    /** D36: DEMO_BUDGET_USD; sin él no hay `demo`. */
    demo?: DemoBudgetConfig;
  } = {},
) {
  const profile = account?.status === "activa" ? account.profile : undefined;
  // Mismo criterio que el gateway: con `required` solo cobra quien tiene su
  // CLABE activa (una operadora fija, sin cuenta, tampoco).
  const canCharge =
    !options.requireOwnAccount || Boolean(receivingBankAccount(account));
  const demo = demoStatus(account, options.demo);
  return {
    operatorId: caller.operatorId,
    businessId: caller.businessId,
    // Quien entra solo con Google (D19) no tiene teléfono verificado: null.
    phone: caller.phone ? (normalizePhone(caller.phone) ?? caller.phone) : null,
    ...(profile
      ? {
          profile: {
            name: profile.name,
            clinic: profile.clinic,
            ...(profile.specialty ? { specialty: profile.specialty } : {}),
            priceMinor: profile.priceMinor,
            depositMinor: profile.depositMinor,
            depositPercent: profile.depositPercent ?? 0,
            clabeMasked: maskClabe(profile.clabe),
            holder: profile.holder,
          },
          bank: appBank(account?.bank),
        }
      : {}),
    channel: account?.channel ?? "en-corto",
    clientChannel,
    // D30: 0 = apagado (también si aún no decide o no tiene cuenta propia).
    unconfirmedAlertHours:
      account?.status === "activa"
        ? (account.settings?.unconfirmedAlertHours ?? 0)
        : 0,
    /**
     * false: la CLABE aún no está activa y BANK_ROUTING=required. La app y la
     * web avisan que, por ahora, a los clientes solo se les pide confirmar
     * asistencia y no se cobra nada.
     */
    canCharge,
    /**
     * D36: tope de la demo (solo lectura). Falta sin DEMO_BUDGET_USD, sin
     * cuenta propia o con la cuenta exenta. Con `capped`, el equipo responde
     * «Llegaste al límite de la demo…» y no salen plantillas.
     */
    ...(demo ? { demo } : {}),
  };
}

const PATCH_KEYS = new Set([
  "name",
  "clinic",
  "specialty",
  "priceMinor",
  "depositMinor",
  "depositPercent",
  "clabe",
  "holder",
]);

const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);

/**
 * Aplica un PATCH al perfil actual y revalida todo con las reglas del alta.
 * Devuelve el perfil nuevo o el error en palabras de la operadora.
 */
export function patchProfile(
  current: AccountProfile,
  patch: Record<string, unknown>,
): AccountProfile | string {
  const keys = Object.keys(patch);
  if (keys.length === 0) return "No hay nada que cambiar.";
  if (keys.some((k) => !PATCH_KEYS.has(k))) return "Hay un campo no permitido.";
  for (const k of ["name", "clinic", "holder", "clabe"] as const)
    if (k in patch && typeof patch[k] !== "string") return `Revisa ${k}.`;
  if (
    "specialty" in patch &&
    patch.specialty !== null &&
    typeof patch.specialty !== "string"
  )
    return "Revisa la especialidad.";
  if ("priceMinor" in patch && !isInt(patch.priceMinor))
    return "Revisa el precio de la consulta.";
  if ("depositMinor" in patch && !isInt(patch.depositMinor))
    return "El anticipo debe ser de 0 hasta el precio de la consulta.";
  if ("depositPercent" in patch && !isInt(patch.depositPercent))
    return DEPOSIT_PERCENT_MESSAGE;
  if ("clabe" in patch && !/^\d{18}$/.test(patch.clabe as string))
    return "Revisa tu CLABE.";
  const merged = { ...current, ...patch } as Record<string, unknown>;
  // Mandar uno de los dos anticipos > 0 apaga el otro (D27); mandar los dos
  // > 0 lo rechaza `parseSignup`.
  if ((patch.depositPercent as number) > 0 && !("depositMinor" in patch))
    merged.depositMinor = 0;
  if ((patch.depositMinor as number) > 0 && !("depositPercent" in patch))
    merged.depositPercent = 0;
  return parseSignup({
    nombre: merged.name,
    consultorio: merged.clinic,
    especialidad: merged.specialty ?? undefined,
    precio: (merged.priceMinor as number) / 100,
    anticipo: (merged.depositMinor as number) / 100,
    anticipo_pct: merged.depositPercent ?? 0,
    clabe: merged.clabe,
    titular: merged.holder,
  });
}

/**
 * `PATCH /v1/me`. Cambiar CLABE o titular vuelve a registrar la cuenta en pey:
 * `bank.status` regresa a `por-registrar` en la misma escritura. Una CLABE
 * nueva pasa por `clabeVerdict` (D22): ocupada o reservada → `clabe_taken`;
 * la reservada de su dueño queda `activa` sin pey (también si solo cambia el
 * titular, para no registrarla otra vez).
 */
export async function updateAppProfile(
  store: AppProfileStore,
  operatorId: string,
  patch: Record<string, unknown>,
  now: Date,
  platform?: PlatformClabe,
): Promise<
  | { account: Account }
  | { error: string }
  | "no_profile"
  | "conflict"
  | "clabe_taken"
> {
  // D30: el aviso de citas sin confirmar no es del perfil del alta: se
  // valida y se guarda aparte (no exige perfil, sí cuenta activa).
  const { unconfirmedAlertHours: hours, ...profilePatch } = patch;
  const withHours = "unconfirmedAlertHours" in patch;
  if (withHours && !isUnconfirmedHours(hours))
    return { error: UNCONFIRMED_HOURS_MESSAGE };
  const account = await store.get(operatorId);
  if (withHours && Object.keys(profilePatch).length === 0) {
    if (account?.status !== "activa" || !store.setUnconfirmedAlert)
      return "no_profile";
    if (
      !(await store.setUnconfirmedAlert(
        operatorId,
        hours as UnconfirmedAlertHours,
        now,
      ))
    )
      return "conflict";
    const saved = await store.get(operatorId);
    return saved ? { account: saved } : "conflict";
  }
  const current = account?.status === "activa" ? account.profile : undefined;
  if (!account || !current) return "no_profile";
  if (withHours && !store.setUnconfirmedAlert) return "no_profile";
  const next = patchProfile(current, profilePatch);
  if (typeof next === "string") return { error: next };
  const clabeChanged = next.clabe !== current.clabe;
  const resetBank = clabeChanged || next.holder !== current.holder;
  // La CLABE se revisa solo si cambia: la que ya tiene es suya.
  const verdict = clabeChanged
    ? await clabeVerdict(store, account, next.clabe, platform)
    : "ok";
  if (verdict === "taken") return "clabe_taken";
  // Solo cambia el titular de la CLABE reservada de su dueño: sigue sin pey.
  const owned =
    verdict === "platform" ||
    (resetBank &&
      !clabeChanged &&
      account.platformClabeOwner === true &&
      platform !== undefined &&
      clabeSha256(next.clabe) === platform.sha256);
  const saved = await store.updateProfile(
    operatorId,
    { clabe: current.clabe, holder: current.holder },
    next,
    owned ? platformBank(now) : resetBank,
    now,
  );
  if (saved === "clabe_taken") return saved;
  if (!saved) return "conflict";
  if (!withHours || !store.setUnconfirmedAlert) return { account: saved };
  await store.setUnconfirmedAlert(
    operatorId,
    hours as UnconfirmedAlertHours,
    now,
  );
  return { account: (await store.get(operatorId)) ?? saved };
}

/**
 * `POST /v1/me/bank/retry`: vuelve a poner en fila una CLABE rechazada. El
 * api solo cambia el estado; el registro con pey lo hace el worker
 * (`processNextBankRegistration`). Si pey ya tiene la cuenta (`peyId`), no se
 * registra otra vez (podría duplicarla): se vuelve a consultar su estado.
 * - `queued`: quedó en fila (o ya estaba en fila o en curso: idempotente).
 * - `not_retryable`: activa o en revisión manual (reintentar podría duplicar).
 */
export async function retryBankRegistration(
  store: Pick<AccountStore, "get"> & BankRetryWriter,
  operatorId: string,
  now: Date,
): Promise<
  | { status: "queued"; account: Account }
  | { status: "not_retryable"; account: Account }
  | "no_profile"
  | "conflict"
> {
  const account = await store.get(operatorId);
  const profile = account?.status === "activa" ? account.profile : undefined;
  if (!account || !profile) return "no_profile";
  const current = account.bank?.status ?? null;
  if (current === "activa" || current === "pendiente-manual")
    return { status: "not_retryable", account };
  // Sin `bank` (cuenta anterior al registro) también se pone en fila.
  if (current !== null && current !== "rechazada")
    return { status: "queued", account };
  const stamp = now.toISOString();
  const peyId = account.bank?.peyId;
  const next: AccountBank = peyId
    ? {
        peyId,
        status: "pendiente",
        registeredAt: stamp,
        nextAt: stamp,
        updatedAt: stamp,
      }
    : { status: "por-registrar", updatedAt: stamp };
  const saved = await store.retryBank(
    operatorId,
    { clabe: profile.clabe, holder: profile.holder, status: current },
    next,
    now,
  );
  return saved ? { status: "queued", account: saved } : "conflict";
}
