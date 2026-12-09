import { reply } from "../respond.js";
import type { ApiDependencies, Route } from "../types.js";

// GET /health: 503 si la persistencia no responde o el proceso está cerrando.
export function healthRoute(deps: ApiDependencies): Route {
  return async (req, res, path) => {
    if (req.method !== "GET" || path !== "/health") return false;
    const connected = (await deps.isConnected?.()) ?? true;
    reply(res, connected ? 200 : 503, {
      status: connected ? "ok" : "unavailable",
    });
    return true;
  };
}
