import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { sameOriginGuard } from "./business-access.js";
import { HttpError, replyFailure } from "./http/respond.js";
import { connectionsRoute } from "./http/routes/connections.js";
import { healthRoute } from "./http/routes/health.js";
import { kapsoWebhookRoute } from "./http/routes/kapso-webhook.js";
import { loginRoute } from "./http/routes/login.js";
import { peyWebhookRoute } from "./http/routes/pey-webhook.js";
import { portalAssetsRoute } from "./http/routes/portal-assets.js";
import { previewLabRoute } from "./http/routes/preview-lab.js";
import { type ApiDependencies, createClock, type Route } from "./http/types.js";
import { V1_OPERATIONS } from "./http/v1/registry.js";
import { v1Route, v1UnavailableRoute } from "./http/v1/router.js";

export type { BusinessApiAccess } from "./business-access.js";
export type {
  ApiDependencies,
  PanelTenant,
  TestReplyReceiver,
} from "./http/types.js";
export type {
  OperatorCaller,
  V1Caller,
  V1Dependencies,
} from "./http/v1/types.js";

// Crea el servidor HTTP y monta las rutas en orden; la primera que responde gana.
export function createApi(deps: ApiDependencies) {
  if (deps.mode === "live" && !deps.business) {
    throw new Error("Live API requires business configuration");
  }
  if (deps.webLogin && !deps.business) {
    throw new Error("Google login requires business configuration");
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
  // Valida el origen público aunque no haya login: un error de configuración
  // se ve al arrancar.
  const sameOrigin = deps.business
    ? sameOriginGuard(deps.business.origin, deps.mode)
    : undefined;
  // /v1 solo existe si la composición lo pide; solo con bearer (D19).
  if (deps.v1) routes.push(v1Route(deps.v1, V1_OPERATIONS, clock));
  // API_V1=on pero sus colecciones no abrieron: /v1 responde 503 y lo demás
  // (webhooks de pey y Kapso, login) sigue arriba.
  else if (deps.v1Unavailable) routes.push(v1UnavailableRoute());
  if (deps.business && sameOrigin) {
    routes.push(portalAssetsRoute());
    if (deps.webLogin)
      routes.push(
        loginRoute(
          deps.business,
          deps.webLogin,
          sameOrigin,
          clock,
          deps.trustProxyHops ?? 0,
        ),
      );
    if (deps.connections)
      routes.push(connectionsRoute(deps.connections, clock));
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
