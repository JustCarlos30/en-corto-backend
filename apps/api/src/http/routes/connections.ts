import type { ServerResponse } from "node:http";
import type {
  BusinessApiAccess,
  businessSessions,
} from "../../business-access.js";
import {
  connectPage,
  connectResult,
  connectScript,
} from "../../connections-page.js";
import { readBody } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { ApiDependencies, Clock, Route } from "../types.js";

type Sessions = ReturnType<typeof businessSessions>;
type Connections = NonNullable<ApiDependencies["connections"]>;

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

function page(
  res: ServerResponse,
  status: number,
  html: string,
  cookie?: string,
) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": CSP,
    ...(cookie ? { "set-cookie": cookie } : {}),
  });
  res.end(html);
}

/**
 * Cookie que ata la ida y vuelta con el proveedor a este navegador. La usan
 * /oauth/start (enlace de WhatsApp) y el botón Conectar del panel.
 */
export function oauthBinding(origin: string) {
  const secure = origin.startsWith("https:");
  const bindingName = secure ? "__Host-encorto-oauth" : "encorto-oauth-preview";
  const bindingCookie = (value: string, maxAge: number) =>
    `${bindingName}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  return { bindingName, bindingCookie };
}

// Conexiones OAuth de solo lectura (ADR 0015):
// GET /conectar(.js), POST /oauth/start y GET /oauth/callback.
// El enlace solo sirve con la sesión de la operadora; el regreso exige
// state + cookie de vínculo + PKCE.
export function connectionsRoute(
  business: BusinessApiAccess,
  connections: Connections,
  sessions: Sessions,
  clock: Clock,
  panel = false,
): Route {
  const { bindingName, bindingCookie } = oauthBinding(business.origin);
  return async (req, res, path) => {
    if (req.method === "GET" && path === "/conectar") {
      page(res, 200, connectPage);
      return true;
    }
    if (req.method === "GET" && path === "/conectar.js") {
      res.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(connectScript);
      return true;
    }
    if (req.method === "POST" && path === "/oauth/start") {
      // El origen se comprueba antes de leer cualquier cuerpo.
      if (!sessions.sameOrigin(req)) throw new HttpError(403);
      const body = await readBody(req);
      const token =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>).token
          : undefined;
      if (typeof token !== "string" || Object.keys(body as object).length !== 1)
        throw new HttpError(400);
      const at = clock.date();
      const operatorId = await sessions.operator(req, at);
      if (!operatorId) throw new HttpError(401);
      const started = await connections.start(token, operatorId, at);
      if (!started) throw new HttpError(410);
      res.setHeader("set-cookie", bindingCookie(started.binding, 600));
      reply(res, 200, { url: started.url });
      return true;
    }
    if (req.method === "GET" && path === "/oauth/callback") {
      const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const binding = (req.headers.cookie ?? "")
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.startsWith(`${bindingName}=`))
        .map((part) => part.slice(bindingName.length + 1));
      const state = query.get("state") ?? "";
      const code = query.get("code") ?? "";
      // Solicitud con bearer (app o dashboard, D8): no se canjea aquí. Se
      // guarda el código sellado y se vuelve a la URL fija con el ticket. La
      // cookie de vínculo no se toca: es de otro flujo.
      if (connections.capture) {
        const location = await connections.capture(
          state,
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
      }
      const result =
        binding.length === 1 && code && !query.has("error")
          ? await connections.complete(
              state,
              binding[0] ?? "",
              code,
              clock.date(),
            )
          : "rejected";
      page(
        res,
        result === "connected" ? 200 : 400,
        connectResult(result, panel),
        bindingCookie("", 0),
      );
      return true;
    }
    return false;
  };
}
