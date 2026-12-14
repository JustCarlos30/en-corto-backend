import type { BusinessAuthStore } from "@encorto/application";
import type { Db } from "mongodb";
import { openBusinessExchangeLimit } from "./exchange-limit.js";
import { ensureLoginIndexes } from "./indexes.js";
import { loginOperations } from "./login.js";
import type { LoginRequest } from "./records.js";
import { sessionOperations } from "./session.js";

export type { LoginRequest } from "./records.js";

// Compone el puerto BusinessAuthStore para un negocio y modo.
export async function openBusinessAuthStore(
  db: Db,
  businessId: string,
  mode: "preview" | "live",
): Promise<BusinessAuthStore> {
  if (!businessId || (mode !== "preview" && mode !== "live")) {
    throw new Error("Invalid business auth scope");
  }
  const collection = db.collection<LoginRequest>("business_auth_requests");
  const scope = { businessId, mode };
  const reserveExchange = await openBusinessExchangeLimit(db, businessId, mode);
  await ensureLoginIndexes(collection);
  return {
    reserveExchange,
    ...loginOperations(collection, scope),
    ...sessionOperations(collection, scope),
  };
}
