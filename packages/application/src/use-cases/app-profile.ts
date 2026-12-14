// API v1: perfil de la operadora. Misma validación que el alta (`parseSignup`,
// con dígito verificador de la CLABE). La CLABE nunca sale completa.
import type { AccountProfileWriter } from "../ports/account-profile.js";
import type {
  Account,
  AccountProfile,
  AccountStore,
} from "../ports/account-store.js";
import { parseSignup } from "./accounts.js";
import { normalizePhone } from "./panel.js";

export type AppProfileStore = Pick<AccountStore, "get"> & AccountProfileWriter;

/** «•••• 1234»: solo los últimos 4 dígitos. */
export const maskClabe = (clabe: string) => `•••• ${clabe.slice(-4)}`;

/**
 * Perfil para `GET /v1/me`. Una operadora fija (de la plataforma, sin cuenta
 * propia) no tiene perfil ni cuenta de pey: esos bloques no aparecen.
 */
export function appMe(
  caller: { operatorId: string; businessId: string; phone: string },
  account: Account | null,
) {
  const profile = account?.status === "activa" ? account.profile : undefined;
  return {
    operatorId: caller.operatorId,
    businessId: caller.businessId,
    phone: normalizePhone(caller.phone) ?? caller.phone,
    ...(profile
      ? {
          profile: {
            name: profile.name,
            clinic: profile.clinic,
            ...(profile.specialty ? { specialty: profile.specialty } : {}),
            priceMinor: profile.priceMinor,
            depositMinor: profile.depositMinor,
            clabeMasked: maskClabe(profile.clabe),
            holder: profile.holder,
          },
          bank: { status: account?.bank?.status ?? "por-registrar" },
        }
      : {}),
    channel: account?.channel ?? "en-corto",
  };
}

const PATCH_KEYS = new Set([
  "name",
  "clinic",
  "specialty",
  "priceMinor",
  "depositMinor",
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
  if ("clabe" in patch && !/^\d{18}$/.test(patch.clabe as string))
    return "Revisa tu CLABE.";
  const merged = { ...current, ...patch } as Record<string, unknown>;
  return parseSignup({
    nombre: merged.name,
    consultorio: merged.clinic,
    especialidad: merged.specialty ?? undefined,
    precio: (merged.priceMinor as number) / 100,
    anticipo: (merged.depositMinor as number) / 100,
    clabe: merged.clabe,
    titular: merged.holder,
  });
}

/**
 * `PATCH /v1/me`. Cambiar CLABE o titular vuelve a registrar la cuenta en pey:
 * `bank.status` regresa a `por-registrar` en la misma escritura.
 */
export async function updateAppProfile(
  store: AppProfileStore,
  operatorId: string,
  patch: Record<string, unknown>,
  now: Date,
): Promise<
  { account: Account } | { error: string } | "no_profile" | "conflict"
> {
  const account = await store.get(operatorId);
  const current = account?.status === "activa" ? account.profile : undefined;
  if (!current) return "no_profile";
  const next = patchProfile(current, patch);
  if (typeof next === "string") return { error: next };
  const resetBank =
    next.clabe !== current.clabe || next.holder !== current.holder;
  const saved = await store.updateProfile(
    operatorId,
    { clabe: current.clabe, holder: current.holder },
    next,
    resetBank,
    now,
  );
  return saved ? { account: saved } : "conflict";
}
