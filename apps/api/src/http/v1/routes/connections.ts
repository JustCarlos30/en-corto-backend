// /v1 · Conexiones MCP (espejo del panel, ADR 0018).
// Contrato: docs/api/openapi.yaml. Mismos casos de uso que /panel/api/conexiones.
// Desconectar solo encola (el worker revoca). Conectar exige hoy la cookie del
// panel: el regreso de Google se ata a este navegador con la cookie de vínculo.
// Con bearer (app móvil) responde 501; el diseño está en DECISIONS.md (D8).
import { isPanelProvider } from "@encorto/application";
import type { PanelTenant } from "../../types.js";
import { V1Error } from "../errors.js";
import { need, send, throttle } from "../http.js";
import { operation, type V1Operation } from "../types.js";

type TenantConnections = NonNullable<PanelTenant["connections"]>;

/** Deps de este recurso (`deps.v1.connections`). */
export type ConnectionsDeps = {
  /** Conexiones del consultorio; undefined = conexiones no configuradas. */
  open(businessId: string): Promise<TenantConnections | undefined>;
  /** Cookie de vínculo de /oauth/callback (`oauthBinding(origin)`). */
  bindingCookie(value: string, maxAgeSeconds: number): string;
};

/** Proveedor del path; uno desconocido no existe (404, como el contrato). */
function provider(value: string | undefined) {
  if (!isPanelProvider(value)) throw new V1Error("not_found");
  return value;
}

// GET /v1/connections
export const listConnections = operation<"operator">({
  operationId: "listConnections",
  method: "GET",
  path: "/connections",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.connections);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const connections = await deps.open(ctx.caller.businessId);
    send(ctx, 200, {
      available: Boolean(connections),
      items: connections ? await connections.list() : [],
    });
  },
});

// POST /v1/connections/{provider}/connect
export const connectProvider = operation<"operator">({
  operationId: "connectProvider",
  method: "POST",
  path: "/connections/{provider}/connect",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.connections);
    const which = provider(ctx.params.provider);
    // Sin cookie no hay con qué atar el regreso al navegador que empezó: un
    // enlace con solo `state` permitiría conectar el calendario de otra
    // persona a este consultorio (DECISIONS.md, D8).
    if (ctx.caller.via !== "cookie")
      throw new V1Error(
        "not_implemented",
        "Conecta tu calendario desde el panel web por ahora.",
      );
    await throttle(ctx, "default", ctx.caller.operatorId);
    const connections = await deps.open(ctx.caller.businessId);
    if (!connections) throw new V1Error("unavailable");
    const started = await connections.connect(
      which,
      ctx.caller.operatorId,
      ctx.clock.date(),
    );
    if (started === "connected")
      throw new V1Error("conflict", "Ya está conectada.");
    if (!started) throw new V1Error("unavailable");
    // Misma cookie de vínculo que el panel: el regreso exige este navegador.
    ctx.res.setHeader("set-cookie", deps.bindingCookie(started.binding, 600));
    send(ctx, 200, { url: started.url });
  },
});

// POST /v1/connections/{provider}/disconnect
export const disconnectProvider = operation<"operator">({
  operationId: "disconnectProvider",
  method: "POST",
  path: "/connections/{provider}/disconnect",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.connections);
    const which = provider(ctx.params.provider);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const connections = await deps.open(ctx.caller.businessId);
    if (!connections) throw new V1Error("unavailable");
    const state = await connections.disconnect(
      which,
      ctx.caller.operatorId,
      ctx.clock.date(),
    );
    if (state !== "closing")
      throw new V1Error("conflict", "No estaba conectada.");
    send(ctx, 202, { state });
  },
});

export const connectionsOperations: V1Operation[] = [
  listConnections,
  connectProvider,
  disconnectProvider,
];
