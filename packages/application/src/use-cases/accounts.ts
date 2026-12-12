import { randomBytes } from "node:crypto";
import type {
  Account,
  AccountProfile,
  AccountStore,
} from "../ports/account-store.js";

// Alta de cuentas por chat (ADR 0017): el agente arma el borrador y la persona confirma.

/** CLABE de 18 dígitos con dígito verificador (pesos 3, 7, 1). */
export function validClabe(clabe: string): boolean {
  if (!/^\d{18}$/.test(clabe)) return false;
  const weights = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i++)
    sum += (Number(clabe[i]) * (weights[i % 3] as number)) % 10;
  return (10 - (sum % 10)) % 10 === Number(clabe[17]);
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
    clabe,
    holder,
  };
}

export const newBusinessId = () => `c${randomBytes(10).toString("hex")}`;

/**
 * Activa la cuenta con el borrador que la persona confirmó con «Sí» por chat
 * (el `operatorId` ya viene autenticado por la firma de Kapso). null si no hay
 * borrador o ya no es prospecto.
 */
export async function confirmSignup(
  accounts: AccountStore,
  operatorId: string,
  now: Date,
): Promise<Account | null> {
  const draft = (await accounts.get(operatorId))?.draft;
  if (!draft || typeof parseSignup(toInput(draft)) === "string") return null;
  return accounts.completeSignup(operatorId, draft, newBusinessId(), now);
}

/** Perfil → la forma de entrada de `parseSignup` (revalida antes de activar). */
const toInput = (p: AccountProfile): Record<string, unknown> => ({
  nombre: p.name,
  consultorio: p.clinic,
  especialidad: p.specialty,
  precio: p.priceMinor / 100,
  anticipo: p.depositMinor / 100,
  clabe: p.clabe,
  titular: p.holder,
});
