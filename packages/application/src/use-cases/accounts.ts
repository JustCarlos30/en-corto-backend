import { randomBytes } from "node:crypto";
import { validDepositPercent } from "../operations/deposit.js";
import type {
  Account,
  AccountProfile,
  AccountStore,
} from "../ports/account-store.js";
import {
  clabeVerdict,
  type PlatformClabe,
  platformBank,
} from "./clabe-owner.js";

// Alta de cuentas por chat (ADR 0017): el agente arma el borrador y la persona confirma.

/** Dígito verificador de los primeros 17 dígitos de una CLABE (pesos 3, 7, 1). */
export function clabeCheckDigit(first17: string): number {
  const weights = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i++)
    sum += (Number(first17[i]) * (weights[i % 3] as number)) % 10;
  return (10 - (sum % 10)) % 10;
}

/** CLABE de 18 dígitos con dígito verificador (pesos 3, 7, 1). */
export function validClabe(clabe: string): boolean {
  if (!/^\d{18}$/.test(clabe)) return false;
  return clabeCheckDigit(clabe) === Number(clabe[17]);
}

const text = (v: unknown, min: number, max: number) =>
  typeof v === "string" && v.trim().length >= min && v.trim().length <= max
    ? v.trim().replace(/\s+/g, " ")
    : undefined;

/** Pesos con hasta 2 decimales → centavos; undefined si no es válido. */
const pesos = (v: unknown, min: number, max: number) => {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max)
    return undefined;
  const minor = Math.round(n * 100);
  return Math.abs(minor - n * 100) < 1e-6 ? minor : undefined;
};

/** Datos del alta → perfil, o el primer error en palabras de la usuaria. */
export function parseSignup(
  input: Record<string, unknown>,
): AccountProfile | string {
  const name = text(input.nombre, 2, 60);
  if (!name) return "Escribe tu nombre.";
  const clinic = text(input.consultorio, 2, 60);
  if (!clinic) return "Escribe el nombre de tu consultorio.";
  const specialty =
    input.especialidad === undefined || input.especialidad === ""
      ? undefined
      : text(input.especialidad, 1, 40);
  if (input.especialidad && !specialty) return "Revisa la especialidad.";
  const priceMinor = pesos(input.precio, 1, 100_000);
  if (priceMinor === undefined) return "Revisa el precio de la consulta.";
  const depositMinor =
    input.anticipo === undefined ||
    input.anticipo === "" ||
    input.anticipo === null
      ? 0
      : pesos(input.anticipo, 0, priceMinor / 100);
  if (depositMinor === undefined)
    return "El anticipo debe ser de 0 hasta el precio de la consulta.";
  const rawPercent = input.anticipo_pct;
  const depositPercent =
    rawPercent === undefined || rawPercent === "" || rawPercent === null
      ? 0
      : typeof rawPercent === "string"
        ? Number(rawPercent)
        : rawPercent;
  if (!validDepositPercent(depositPercent)) return DEPOSIT_PERCENT_MESSAGE;
  if (depositMinor > 0 && depositPercent > 0) return DEPOSIT_BOTH_MESSAGE;
  const clabe =
    typeof input.clabe === "string" ? input.clabe.replace(/\s/g, "") : "";
  if (!validClabe(clabe)) return "Revisa tu CLABE.";
  const holder = text(input.titular, 2, 80);
  if (!holder) return "Escribe el nombre del titular de la cuenta.";
  return {
    name,
    clinic,
    ...(specialty ? { specialty } : {}),
    priceMinor,
    depositMinor,
    ...(depositPercent > 0 ? { depositPercent } : {}),
    clabe,
    holder,
  };
}

/** Error de `depositPercent` fuera de rango (D27). */
export const DEPOSIT_PERCENT_MESSAGE =
  "El anticipo en porcentaje debe ser un número entero de 0 a 90.";
/** Error de anticipo fijo y porcentaje a la vez (D27). */
export const DEPOSIT_BOTH_MESSAGE =
  "Elige un anticipo fijo o un porcentaje, no los dos.";

export const newBusinessId = () => `c${randomBytes(10).toString("hex")}`;

/**
 * Activa la cuenta con el borrador que la persona confirmó con «Sí» (el
 * `operatorId` ya viene autenticado). null si no hay borrador o ya no es
 * prospecto; `clabe_taken` si la CLABE ya es de otra cuenta activa o es la
 * reservada de la plataforma y esta cuenta no es de sus dueños
 * (`clabeVerdict`). La CLABE reservada del dueño queda `activa` sin pey.
 */
export async function confirmSignup(
  accounts: AccountStore,
  operatorId: string,
  now: Date,
  platform?: PlatformClabe,
): Promise<Account | null | "clabe_taken"> {
  const account = await accounts.get(operatorId);
  const draft = account?.draft;
  if (!account || !draft || typeof parseSignup(toInput(draft)) === "string")
    return null;
  const verdict = await clabeVerdict(accounts, account, draft.clabe, platform);
  if (verdict === "taken") return "clabe_taken";
  return accounts.completeSignup(
    operatorId,
    draft,
    newBusinessId(),
    now,
    verdict === "platform" ? platformBank(now) : undefined,
  );
}

/** Perfil → la forma de entrada de `parseSignup` (revalida antes de activar). */
const toInput = (p: AccountProfile): Record<string, unknown> => ({
  nombre: p.name,
  consultorio: p.clinic,
  especialidad: p.specialty,
  precio: p.priceMinor / 100,
  anticipo: p.depositMinor / 100,
  anticipo_pct: p.depositPercent ?? 0,
  clabe: p.clabe,
  titular: p.holder,
});
