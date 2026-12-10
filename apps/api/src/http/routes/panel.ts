import type { IncomingMessage } from "node:http";
import {
  type PanelStore,
  listPanelPatients,
  panelAgenda,
  savePanelPatients,
} from "@yacayo/application";
import type { businessSessions } from "../../business-access.js";
import { panelPage, panelScript, panelStyle } from "../../panel-page.js";
import { readRawBody } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { Clock, Route } from "../types.js";

type Sessions = ReturnType<typeof businessSessions>;

const ASSETS: Record<string, [string, () => string]> = {
  "/panel": ["text/html; charset=utf-8", panelPage],
  "/panel.js": ["text/javascript; charset=utf-8", () => panelScript],
  "/panel.css": ["text/css; charset=utf-8", () => panelStyle],
};
/** Importar 200 pacientes cabe holgado; nada más grande llega a parsearse. */
const PANEL_BODY_LIMIT = 32 * 1024;

async function json(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse(
      (await readRawBody(req, PANEL_BODY_LIMIT)).toString("utf8"),
    );
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400);
  }
}

// GET /panel(.js|.css), GET y POST /panel/api/pacientes, GET /panel/api/agenda.
// Todo lo de /panel/api exige la sesión de la operadora; los POST, mismo origen.
export function panelRoute(
  store: PanelStore,
  sessions: Sessions,
  clock: Clock,
): Route {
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
    throw new HttpError(404);
  };
}
