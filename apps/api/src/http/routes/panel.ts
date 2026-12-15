import type { IncomingMessage } from "node:http";
import {
  forgetPanelFact,
  isPanelProvider,
  listPanelMemory,
  listPanelPatients,
  panelAgenda,
  savePanelPatients,
} from "@encorto/application";
import type { businessSessions } from "../../business-access.js";
import { panelPage, panelScript, panelStyle } from "../../panel-page.js";
import { readRawBody } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { Clock, PanelTenant, Route } from "../types.js";
import { oauthBinding } from "./connections.js";

type Sessions = ReturnType<typeof businessSessions>;

const ASSETS: Record<string, [string, () => string]> = {
  "/panel": ["text/html; charset=utf-8", panelPage],
  "/panel.js": ["text/javascript; charset=utf-8", () => panelScript],
  "/panel.css": ["text/css; charset=utf-8", () => panelStyle],
};
/** Importar 200 pacientes cabe holgado; nada más grande llega a parsearse. */
const PANEL_BODY_LIMIT = 32 * 1024;
/** Conectar, desconectar y olvidar llevan un solo campo corto. */
const ACTION_BODY_LIMIT = 256;

async function json(
  req: IncomingMessage,
  limit = PANEL_BODY_LIMIT,
): Promise<unknown> {
  try {
    return JSON.parse((await readRawBody(req, limit)).toString("utf8"));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400);
  }
}

/** Cuerpo `{ [field]: valor }` exacto; cualquier otra forma es 400. */
async function single(req: IncomingMessage, field: string): Promise<unknown> {
  const body = await json(req, ACTION_BODY_LIMIT);
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !Object.hasOwn(body, field)
  )
    throw new HttpError(400);
  return (body as Record<string, unknown>)[field];
}

// GET /panel(.js|.css), GET y POST /panel/api/pacientes, GET /panel/api/agenda,
// GET /panel/api/conexiones (+ POST conectar y desconectar) y
// GET /panel/api/memoria (+ POST olvidar).
// Todo lo de /panel/api exige la sesión de la operadora; los POST, mismo origen.
// Cada sesión ve solo los datos de su consultorio (`tenantOf`, ADR 0020).
/**
 * @deprecated Rutas del panel viejo (/panel, /panel/api/*). El dashboard
 * (/app/) usa /v1 con la misma cookie; se retiran con API_V1=on en
 * producción. Ver docs/deuda.md.
 */
export function panelRoute(
  tenantOf: (operatorId: string) => Promise<PanelTenant | null>,
  sessions: Sessions,
  clock: Clock,
  origin: string,
): Route {
  const { bindingCookie } = oauthBinding(origin);
  return async (req, res, path) => {
    const asset = ASSETS[path];
    if (asset && req.method === "GET") {
      res.writeHead(200, {
        "content-type": asset[0],
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      });
      res.end(asset[1]());
      return true;
    }
    if (!path.startsWith("/panel/api/")) return false;
    if (req.method === "POST" && !sessions.sameOrigin(req))
      throw new HttpError(403);
    const operatorId = await sessions.operator(req, clock.date());
    if (!operatorId) throw new HttpError(401);
    const tenant = await tenantOf(operatorId);
    if (!tenant) throw new HttpError(401);
    const { store } = tenant;
    if (path === "/panel/api/pacientes" && req.method === "GET") {
      reply(res, 200, { patients: await listPanelPatients(store) });
      return true;
    }
    if (path === "/panel/api/pacientes" && req.method === "POST") {
      const body = await json(req);
      const rows =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>).patients
          : undefined;
      const result = await savePanelPatients(
        store,
        operatorId,
        rows,
        clock.date(),
      );
      reply(res, "saved" in result ? 200 : 422, result);
      return true;
    }
    if (path === "/panel/api/agenda" && req.method === "GET") {
      const day =
        new URL(req.url ?? "", "http://x").searchParams.get("day") ?? "";
      const charges = await panelAgenda(store, day);
      if (!charges) throw new HttpError(400);
      reply(res, 200, { day, charges });
      return true;
    }
    if (path === "/panel/api/conexiones" && req.method === "GET") {
      reply(res, 200, {
        available: Boolean(tenant.connections),
        connections: tenant.connections ? await tenant.connections.list() : [],
      });
      return true;
    }
    if (path === "/panel/api/memoria" && req.method === "GET") {
      reply(res, 200, {
        available: Boolean(tenant.memory),
        facts: tenant.memory ? await listPanelMemory(tenant.memory) : [],
      });
      return true;
    }
    const action =
      req.method === "POST"
        ? {
            "/panel/api/conexiones/conectar": "provider",
            "/panel/api/conexiones/desconectar": "provider",
            "/panel/api/memoria/olvidar": "id",
          }[path]
        : undefined;
    if (!action) throw new HttpError(404);
    const value = await single(req, action);
    // La sesión se revalida justo antes del efecto, ya leído el cuerpo.
    const at = clock.date();
    if ((await sessions.operator(req, at)) !== operatorId)
      throw new HttpError(401);
    if (path === "/panel/api/memoria/olvidar") {
      if (!tenant.memory) throw new HttpError(404);
      const result = await forgetPanelFact(
        tenant.memory,
        value,
        operatorId,
        at,
      );
      if (result === "invalid") throw new HttpError(400);
      reply(res, result === "forgotten" ? 200 : 404, { result });
      return true;
    }
    if (!tenant.connections) throw new HttpError(404);
    if (!isPanelProvider(value)) throw new HttpError(400);
    if (path === "/panel/api/conexiones/desconectar") {
      const state = await tenant.connections.disconnect(value, operatorId, at);
      reply(res, state === "closing" ? 202 : 409, { state });
      return true;
    }
    const started = await tenant.connections.connect(value, operatorId, at);
    if (started === "connected") {
      reply(res, 409, { state: "active" });
      return true;
    }
    if (!started) throw new HttpError(503);
    // Misma cookie de vínculo que /oauth/start: el regreso exige este navegador.
    res.setHeader("set-cookie", bindingCookie(started.binding, 600));
    reply(res, 200, { url: started.url });
    return true;
  };
}
