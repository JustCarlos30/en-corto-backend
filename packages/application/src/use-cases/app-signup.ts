import type {
  Account,
  AccountProfile,
  AccountStatus,
  AccountStore,
} from "../ports/account-store.js";
import type { AppSessionStore } from "../ports/app-session-store.js";
import { confirmSignup, parseSignup } from "./accounts.js";

// Alta desde la app (ADR 0017 por otro canal): el formulario arma el borrador
// con el mismo `parseSignup` del alta por chat y el «Sí» es POST /signup/confirm,
// que pasa por el mismo `confirmSignup`. Nada de modelo.

/** «•••• 1234»: la CLABE nunca sale completa por la API. */
export const maskClabe = (clabe: string) => `•••• ${clabe.slice(-4)}`;

/** Perfil para la app, con la CLABE enmascarada (SignupDraft / Me.profile). */
export const appProfile = (p: AccountProfile) => ({
  name: p.name,
  clinic: p.clinic,
  ...(p.specialty ? { specialty: p.specialty } : {}),
  priceMinor: p.priceMinor,
  depositMinor: p.depositMinor,
  clabeMasked: maskClabe(p.clabe),
  holder: p.holder,
});

export type AppProfile = ReturnType<typeof appProfile>;

/** Teléfono de WhatsApp (`52…`/`521…`) → 10 dígitos. */
const localPhone = (phone: string) =>
  phone.replace(/^\+/, "").replace(/^52(1)?(?=\d{10}$)/, "");

/** Cuenta activa → esquema `Me` de la API; null si no está activa. */
export function appMe(account: Account) {
  if (account.status !== "activa" || !account.businessId || !account.profile)
    return null;
  return {
    operatorId: account.operatorId,
    businessId: account.businessId,
    phone: localPhone(account.phone),
    profile: appProfile(account.profile),
    bank: { status: account.bank?.status ?? "por-registrar" },
    channel: account.channel ?? "en-corto",
  };
}

export async function signupDraft(
  accounts: AccountStore,
  operatorId: string,
): Promise<{ status: AccountStatus; draft: AppProfile | null }> {
  const account = await accounts.get(operatorId);
  if (account?.status === "activa") return { status: "activa", draft: null };
  return {
    status: "prospecto",
    draft: account?.draft ? appProfile(account.draft) : null,
  };
}

const KEYS = new Set([
  "name",
  "clinic",
  "specialty",
  "priceMinor",
  "depositMinor",
  "clabe",
  "holder",
]);

const minor = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) ? v / 100 : Number.NaN;

/**
 * Valida el formulario (SignupInput) con `parseSignup` y guarda el borrador.
 * `message` está en palabras de la operadora.
 */
export async function saveSignupDraft(
  accounts: AccountStore,
  operatorId: string,
  input: Record<string, unknown>,
): Promise<
  | { status: "saved"; draft: AppProfile }
  | { status: "invalid"; message: string }
  | { status: "conflict" }
> {
  const unknown = Object.keys(input).find((k) => !KEYS.has(k));
  if (unknown) return { status: "invalid", message: "Revisa los datos." };
  if (input.specialty !== undefined && typeof input.specialty !== "string")
    return { status: "invalid", message: "Revisa la especialidad." };
  if (input.clabe !== undefined && typeof input.clabe !== "string")
    return { status: "invalid", message: "Revisa tu CLABE." };
  const parsed = parseSignup({
    nombre: input.name,
    consultorio: input.clinic,
    especialidad: input.specialty ?? "",
    precio: minor(input.priceMinor),
    anticipo: input.depositMinor === undefined ? 0 : minor(input.depositMinor),
    clabe: input.clabe,
    titular: input.holder,
  });
  if (typeof parsed === "string") return { status: "invalid", message: parsed };
  const account = await accounts.get(operatorId);
  if (!account || account.status === "activa") return { status: "conflict" };
  await accounts.saveDraft(operatorId, parsed);
  await accounts.saveLead(operatorId, {
    name: parsed.name,
    clinic: parsed.clinic,
  });
  return { status: "saved", draft: appProfile(parsed) };
}

/**
 * El «Sí» del alta desde la app: activa la cuenta (mismo `confirmSignup`) y
 * sube las sesiones `signup` a `operator`. null = sin borrador o ya activa.
 */
export async function confirmAppSignup(
  deps: {
    accounts: AccountStore;
    sessions: AppSessionStore;
    /** Registro en memoria del proceso (no esperar al refresco). */
    onActivated?: (account: Account) => void;
  },
  operatorId: string,
  now: Date,
): Promise<NonNullable<ReturnType<typeof appMe>> | null> {
  const activated = await confirmSignup(deps.accounts, operatorId, now);
  if (!activated) return null;
  deps.onActivated?.(activated);
  await deps.sessions.promote(operatorId, now);
  return appMe(activated);
}
