import type {
  Account,
  AccountProfile,
  AccountStatus,
  AccountStore,
} from "../ports/account-store.js";
import type { AppSessionStore } from "../ports/app-session-store.js";
import { confirmSignup, parseSignup } from "./accounts.js";
import { appMe, maskClabe } from "./app-profile.js";
import type { PlatformClabe } from "./clabe-owner.js";

// Alta desde la app (ADR 0017 por otro canal): el formulario arma el borrador
// con el mismo `parseSignup` del alta por chat y el «Sí» es POST /signup/confirm,
// que pasa por el mismo `confirmSignup`. Nada de modelo.

/** Perfil para la app, con la CLABE enmascarada (SignupDraft / Me.profile). */
export const appProfile = (p: AccountProfile) => ({
  name: p.name,
  clinic: p.clinic,
  ...(p.specialty ? { specialty: p.specialty } : {}),
  priceMinor: p.priceMinor,
  depositMinor: p.depositMinor,
  depositPercent: p.depositPercent ?? 0,
  clabeMasked: maskClabe(p.clabe),
  holder: p.holder,
});

export type AppProfile = ReturnType<typeof appProfile>;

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
  "depositPercent",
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
    // Entero 0–90; otro tipo (texto, decimal) no pasa `validDepositPercent`.
    anticipo_pct:
      input.depositPercent === undefined ||
      typeof input.depositPercent === "number"
        ? (input.depositPercent ?? 0)
        : Number.NaN,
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
 * sube las sesiones `signup` a `operator`. null = sin borrador o ya activa;
 * `clabe_taken` = la CLABE es de otra cuenta o está reservada (D22).
 */
export async function confirmAppSignup(
  deps: {
    accounts: AccountStore;
    sessions: AppSessionStore;
    /** Registro en memoria del proceso (no esperar al refresco). */
    onActivated?: (account: Account) => void;
    /** PLATFORM_CLABE_SHA256 (D22). */
    platformClabe?: PlatformClabe;
  },
  operatorId: string,
  now: Date,
): Promise<ReturnType<typeof appMe> | null | "clabe_taken"> {
  const activated = await confirmSignup(
    deps.accounts,
    operatorId,
    now,
    deps.platformClabe,
  );
  if (activated === "clabe_taken") return activated;
  if (!activated?.businessId) return null;
  deps.onActivated?.(activated);
  await deps.sessions.promote(operatorId, now);
  // Mismo `Me` que GET /v1/me (un solo mapeador).
  return appMe(
    {
      operatorId: activated.operatorId,
      businessId: activated.businessId,
      phone: activated.phone,
    },
    activated,
  );
}
