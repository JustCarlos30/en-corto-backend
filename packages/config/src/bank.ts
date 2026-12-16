import { type Env, required } from "./env.js";

// Registro de la CLABE de cada consultorio en pey (BANK_REGISTRATION).
// - sin definir u `off`: no corre (los cobros siguen en la cuenta de la plataforma).
// - `manual`: no llama a pey para registrar; deja `pendiente-manual` y, si hay
//   PEY_API_KEY, sondea las cuentas que la plataforma registró a mano.
// - `pey`: registra con POST /bank-account y sondea con GET /bank-account/{id}.
// En preview nunca se llama a pey: `pey` se trata como `manual` sin API key.
// BANK_ROUTING (a qué cuenta de pey va cada cobro nuevo):
// - sin definir u `off`: a la cuenta de la plataforma (PEY_BANK_ACCOUNT_ID o la
//   ligada a la API key).
// - `on`: a la CLABE propia del consultorio si ya está `activa`; si no, a la
//   de la plataforma.
// - `required`: solo a la CLABE propia `activa`; sin ella el cobro se rechaza
//   antes de llamar a pey y no se cobra nada.

export type BankRouting = "off" | "on" | "required";

/** Lo leen worker (a dónde cobra) y api (qué cuentas acepta el webhook). */
export function readBankRouting(env: Env): BankRouting {
  const routing = env.BANK_ROUTING?.trim() || "off";
  if (routing !== "off" && routing !== "on" && routing !== "required")
    throw new Error("Revisa BANK_ROUTING");
  return routing;
}

export function readBankRegistration(env: Env, mode: "preview" | "live") {
  const value = env.BANK_REGISTRATION?.trim() || "off";
  if (!["off", "manual", "pey"].includes(value))
    throw new Error("Revisa BANK_REGISTRATION");
  const routing = readBankRouting(env);
  // Sin registro ninguna cuenta llega a `activa`: `on` nunca cambiaría nada y
  // `required` bloquearía todos los cobros sin decirlo.
  if (value === "off" && routing !== "off")
    throw new Error("BANK_ROUTING requiere BANK_REGISTRATION manual o pey");
  if (value === "off") return undefined;
  const apiKey =
    mode === "live"
      ? value === "pey"
        ? required(env, "PEY_API_KEY")
        : env.PEY_API_KEY?.trim() || undefined
      : undefined;
  return {
    registrar: (mode === "live" && value === "pey" ? "pey" : "manual") as
      | "pey"
      | "manual",
    ...(apiKey ? { apiKey } : {}),
    routing: routing !== "off",
    /** Sin CLABE propia activa no hay cobro (BANK_ROUTING=required). */
    requireOwnAccount: routing === "required",
  };
}
