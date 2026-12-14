import { type Env, required } from "./env.js";

// Registro de la CLABE de cada consultorio en pey (BANK_REGISTRATION).
// - sin definir u `off`: no corre (los cobros siguen en la cuenta de la plataforma).
// - `manual`: no llama a pey para registrar; deja `pendiente-manual` y, si hay
//   PEY_API_KEY, sondea las cuentas que la plataforma registró a mano.
// - `pey`: registra con POST /bank-account y sondea con GET /bank-account/{id}.
// En preview nunca se llama a pey: `pey` se trata como `manual` sin API key.
// BANK_ROUTING=on manda los cobros nuevos a la cuenta propia ya `activa`.

export function readBankRegistration(env: Env, mode: "preview" | "live") {
  const value = env.BANK_REGISTRATION?.trim() || "off";
  if (!["off", "manual", "pey"].includes(value))
    throw new Error("Revisa BANK_REGISTRATION");
  const routing = env.BANK_ROUTING?.trim() || "off";
  if (!["off", "on"].includes(routing)) throw new Error("Revisa BANK_ROUTING");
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
    routing: routing === "on",
  };
}
