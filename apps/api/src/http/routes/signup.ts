import { randomBytes } from "node:crypto";
import { BUSINESS_SESSION_MS, completeSignup } from "@yacayo/application";
import { type BusinessApiAccess, hashToken } from "../../business-access.js";
import { readBody } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { Clock, Route } from "../types.js";

// POST /alta/cuenta: alta desde el portal con el enlace de un solo uso (ADR 0017).
export function signupRoute(business: BusinessApiAccess, clock: Clock): Route {
  const accounts = business.accounts;
  if (!accounts) throw new Error("Signup requires accounts");
  return async (req, res, path) => {
    if (path !== "/alta/cuenta") return false;
    if (req.method !== "POST") throw new HttpError(405);
    const type = String(req.headers["content-type"] ?? "");
    if (!type.startsWith("application/json")) throw new HttpError(415);
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new HttpError(400);
    const input = body as Record<string, unknown>;
    const token = typeof input.token === "string" ? input.token : "";
    const now = clock.date();
    const result = await completeSignup(accounts.store, { token }, input, now);
    if (result === "expired") {
      reply(res, 410, { error: "expired" });
    } else if ("error" in result) {
      reply(res, 400, { error: result.error });
    } else {
      accounts.registry.add(result);
      // Sesión del chat: al volver a WhatsApp ya opera sin escribir «Entrar».
      await business.store.openSignupSession(
        result.operatorId,
        hashToken(randomBytes(32).toString("base64url")),
        now,
        new Date(now.getTime() + BUSINESS_SESSION_MS),
      );
      reply(res, 201, { bot: business.chatPhone ?? "", clabe: "pendiente" });
    }
    return true;
  };
}
