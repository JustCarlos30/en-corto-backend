import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from "node:http";
import { businessSessions } from "./business-access.js";
import { HttpError, replyFailure } from "./http/respond.js";
import { authRoute } from "./http/routes/auth.js";
import { connectionsRoute } from "./http/routes/connections.js";
import { healthRoute } from "./http/routes/health.js";
import { kapsoWebhookRoute } from "./http/routes/kapso-webhook.js";
import { loginRoute } from "./http/routes/login.js";
import { panelRoute } from "./http/routes/panel.js";
import { peyWebhookRoute } from "./http/routes/pey-webhook.js";
import { portalAssetsRoute } from "./http/routes/portal-assets.js";
import { previewLabRoute } from "./http/routes/preview-lab.js";
import {
  type ApiDependencies,
  type PanelTenant,
  type Route,
  createClock,
} from "./http/types.js";
import { V1_OPERATIONS } from "./http/v1/registry.js";
import { v1Route } from "./http/v1/router.js";

export type { BusinessApiAccess } from "./business-access.js";
export type {
  OperatorCaller,
  V1Caller,
  V1Dependencies,
} from "./http/v1/types.js";
export type {
  ApiDependencies,
  PanelTenant,
  TestReplyReceiver,
} from "./http/types.js";

// Crea el servidor HTTP y monta las rutas en orden; la primera que responde gana.
export function createApi(deps: ApiDependencies) {
  if (deps.mode === "live" && !deps.business) {
    throw new Error("Live API requires business configuration");
  }
  if (deps.panel && !deps.business) {
    throw new Error("Panel requires business configuration");
  }
  if (
    (deps.panelConnections ||
      deps.memory ||
      deps.panelTenant ||
      deps.webLogin) &&
    !deps.panel
  ) {
    throw new Error("Panel connections and Google login require the panel");
  }
  if (deps.connections && !deps.business) {
    throw new Error("Connections require business configuration");
  }
  if (deps.receiver && (!deps.replyStore || (!deps.token && !deps.business))) {
    throw new Error(
      "Webhook API requires storage and authentication configuration",
    );
  }
  const clock = createClock(deps);
  const routes: Route[] = [peyWebhookRoute(deps, clock)];
  // Sin login con Google no hay forma de validar una sesión abierta con
  // Google: businessSessions la rechaza (ADR 0020).
  const sessions = deps.business
    ? businessSessions(deps.business, deps.mode, deps.webLogin?.owner)
    : undefined;
  // /v1 solo existe si la composición lo pide; acepta la cookie del panel
  // cuando hay business, y siempre el bearer de la app.
  if (deps.v1) routes.push(v1Route(deps.v1, V1_OPERATIONS, clock, sessions));
  if (deps.business && sessions) {
    routes.push(portalAssetsRoute(), authRoute(deps.business, sessions, clock));
    if (deps.panel) {
      const platform: PanelTenant = {
        store: deps.panel,
        ...(deps.panelConnections
          ? { connections: deps.panelConnections }
          : {}),
        ...(deps.memory ? { memory: deps.memory } : {}),
      };
      routes.push(
        panelRoute(
          deps.panelTenant ?? (async () => platform),
          sessions,
          clock,
          deps.business.origin,
        ),
      );
      if (deps.webLogin)
        routes.push(
          loginRoute(
            deps.business,
            deps.webLogin,
            sessions,
            clock,
            deps.trustProxyHops ?? 0,
          ),
        );
    }
    if (deps.connections)
      routes.push(
        connectionsRoute(
          deps.business,
          deps.connections,
          sessions,
          clock,
          Boolean(deps.panel),
        ),
      );
  }
  routes.push(
    healthRoute(deps),
    kapsoWebhookRoute(deps, clock),
    previewLabRoute(deps, clock),
  );

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? "").split("?")[0] ?? "";
    for (const route of routes) {
      if (await route(req, res, path)) return;
    }
    throw new HttpError(404);
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => replyFailure(res, error));
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  // CloudFront y el balanceador agregan varias cabeceras a las del proveedor;
  // con 32 los webhooks reales de Kapso llegaban con 431. El tamaño total sigue
  // acotado por el límite de 16 KiB de Node.
  server.maxHeadersCount = 100;
  return server;
}
