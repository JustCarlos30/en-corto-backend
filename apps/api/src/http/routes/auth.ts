import type {
  BusinessApiAccess,
  businessSessions,
} from "../../business-access.js";
import { HttpError, reply } from "../respond.js";
import type { Clock, Route } from "../types.js";

type Sessions = ReturnType<typeof businessSessions>;

// GET /auth/me y POST /auth/logout de la cookie de sesión. El dashboard (/app/)
// cierra con /auth/logout; /auth/me queda como comprobación mínima de la
// cookie. La sesión se abre con Google (/login/callback, ADR 0020).
export function authRoute(
  business: BusinessApiAccess,
  sessions: Sessions,
  clock: Clock,
): Route {
  const identity = () => ({
    businessId: business.businessId,
    role: "operator",
  });
  return async (req, res, path) => {
    // El origen se comprueba antes de cualquier efecto.
    if (
      req.method === "POST" &&
      path === "/auth/logout" &&
      !sessions.sameOrigin(req)
    ) {
      throw new HttpError(403);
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
