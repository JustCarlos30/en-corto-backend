import { createHash, randomBytes } from "node:crypto";
import {
  type Account,
  type AccountProfile,
  type AccountStore,
  SIGNUP_LINK_MS,
} from "../ports/account-store.js";

// Alta de cuentas (ADR 0017): una sola validación para el portal y el chat.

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

export const hashSignupToken = (token: string) =>
  createHash("sha256").update(`encorto.signup.v1:${token}`).digest("hex");

/** Token del enlace (43 caracteres base64url); solo se guarda su hash. */
export async function createSignupLink(
  accounts: AccountStore,
  operatorId: string,
  origin: string,
  now: Date,
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await accounts.startSignup(
    operatorId,
    hashSignupToken(token),
    new Date(now.getTime() + SIGNUP_LINK_MS),
  );
  return `${origin}/alta#t=${token}`;
}

export const newBusinessId = () => `c${randomBytes(10).toString("hex")}`;

/**
 * Alta desde el portal (token) o desde el chat (operatorId ya autenticado por la
 * firma de Kapso). Devuelve la cuenta, el error para la usuaria o "expired".
 */
export async function completeSignup(
  accounts: AccountStore,
  via: { token: string } | { operatorId: string },
  input: Record<string, unknown>,
  now: Date,
): Promise<Account | "expired" | { error: string }> {
  if ("token" in via && !/^[A-Za-z0-9_-]{43}$/.test(via.token))
    return "expired";
  const profile = parseSignup(input);
  if (typeof profile === "string") return { error: profile };
  return accounts.completeSignup(
    "token" in via
      ? hashSignupToken(via.token)
      : { operatorId: via.operatorId },
    profile,
    newBusinessId(),
    now,
  );
}
