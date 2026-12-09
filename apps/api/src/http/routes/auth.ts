import type {
  BusinessApiAccess,
  businessSessions,
} from "../../business-access.js";
import { readBody } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { Clock, Route } from "../types.js";

type Sessions = ReturnType<typeof businessSessions>;
type Signal = "business_exchange_limited" | "business_exchange_unavailable";

// Avisa en consola como máximo una vez por minuto y señal.
function throttledSignal() {
  const lastSignal = new Map<string, number>();
  return (name: Signal, at: Date) => {
    const previous = lastSignal.get(name);
    if (previous !== undefined && at.getTime() - previous < 60_000) return;
    lastSignal.set(name, at.getTime());
    console.warn(name);
  };
}

// Solo acepta exactamente { token } con 32 bytes en base64url.
function exchangeToken(body: unknown): string {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !Object.hasOwn(body, "token")
  )
    throw new HttpError(400);
  const token = (body as Record<string, unknown>).token;
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new HttpError(400);
  return token;
}

// POST /auth/exchange, GET /auth/me y POST /auth/logout.
export function authRoute(
  business: BusinessApiAccess,
  sessions: Sessions,
  clock: Clock,
): Route {
  const signal = throttledSignal();
  const identity = () => ({
    businessId: business.businessId,
    role: "operator",
  });
  return async (req, res, path) => {
    // El origen se comprueba antes de leer cualquier cuerpo.
    if (
      req.method === "POST" &&
      ["/auth/exchange", "/auth/logout"].includes(path) &&
      !sessions.sameOrigin(req)
    ) {
      throw new HttpError(403);
    }
    if (req.method === "POST" && path === "/auth/exchange") {
      const token = exchangeToken(await readBody(req));
      const receivedAt = clock.date();
      let cookie: string | null;
      try {
        const retry = await business.reserveExchange(
          req.socket.remoteAddress,
          receivedAt,
        );
        if (!Number.isSafeInteger(retry) || retry < 0) throw new Error();
        if (retry > 0) {
          signal("business_exchange_limited", receivedAt);
          res.setHeader("retry-after", String(retry));
          reply(res, 429, { error: "Request rejected" });
          return true;
        }
        cookie = await sessions.exchange(token, receivedAt);
      } catch {
        signal("business_exchange_unavailable", receivedAt);
        throw new HttpError(503);
      }
      if (!cookie) throw new HttpError(401);
      res.setHeader("set-cookie", cookie);
      reply(res, 200, identity());
      return true;
    }
    if (
      (req.method === "GET" && path === "/auth/me") ||
      (req.method === "POST" && path === "/auth/logout")
    ) {
      if (!(await sessions.operator(req, clock.date())))
        throw new HttpError(401);
      if (path === "/auth/logout") {
        res.setHeader("set-cookie", await sessions.logout(req));
        reply(res, 200, { status: "logged_out" });
      } else reply(res, 200, identity());
      return true;
    }
    return false;
  };
}
