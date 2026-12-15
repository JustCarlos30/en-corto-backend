import { connectResult } from "../../connections-page.js";
import type { ApiDependencies, Clock, Route } from "../types.js";

type Connections = NonNullable<ApiDependencies["connections"]>;

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

// Regreso de Google al conectar el calendario (ADR 0015, D8): GET
// /oauth/callback. Solo existe la conexión con bearer desde la app o el
// dashboard: se guarda el código sellado y se vuelve a la URL fija con el
// ticket; el cliente la completa con POST /v1/connections/{provider}/complete.
// Ya no hay enlace /conectar ni conexión con la cookie del panel.
export function connectionsRoute(
  connections: Connections,
  clock: Clock,
): Route {
  return async (req, res, path) => {
    if (req.method !== "GET" || path !== "/oauth/callback") return false;
    const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
    const code = query.get("code") ?? "";
    const location = await connections.capture(
      query.get("state") ?? "",
      query.has("error") || !code ? null : code,
      clock.date(),
    );
    if (location) {
      res.writeHead(303, {
        location,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      res.end();
      return true;
    }
    // `state` desconocido o vencido: una página de una tarjeta, sin efectos.
    res.writeHead(400, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": CSP,
    });
    res.end(connectResult());
    return true;
  };
}
