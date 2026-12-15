import type { BusinessAuthStore } from "@encorto/application";
import type { Db } from "mongodb";
import { openBusinessExchangeLimit } from "./exchange-limit.js";

// Tope por minuto de Entrar con Google (`business_exchange_limits`) para un
// negocio y modo. Ya no hay sesiones web ni enlaces de «Entrar» en
// `business_auth_requests`: esa colección no se lee ni se escribe (D19).
export async function openBusinessAuthStore(
  db: Db,
  businessId: string,
  mode: "preview" | "live",
): Promise<BusinessAuthStore> {
  if (!businessId || (mode !== "preview" && mode !== "live")) {
    throw new Error("Invalid business auth scope");
  }
  return {
    reserveExchange: await openBusinessExchangeLimit(db, businessId, mode),
  };
}
