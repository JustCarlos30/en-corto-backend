// /v1 · Conexiones MCP (espejo del panel, ADR 0018).
// Contrato: docs/api/openapi.yaml. Mismos casos de uso que /panel/api/conexiones.
// Desconectar solo encola (el worker revoca). Conectar:
// - con la cookie del panel, como siempre: el regreso de Google se ata a este
//   navegador con la cookie de vínculo;
// - con bearer (app móvil y dashboard), DECISIONS.md D8: `connect` devuelve la
//   URL y `binding`; Google vuelve a /oauth/callback, que redirige a la vuelta
//   fija con `state` + `ticket`; `complete` canjea solo con la misma sesión.
import {
  type AppConnectReturn,
  type ConnectionProvider,
  isAppConnectReturn,
  isPanelProvider,
  PANEL_PROVIDERS,
} from "@encorto/application";
import type { PanelTenant } from "../../types.js";
import { V1Error } from "../errors.js";
import { need, readJson, send, throttle } from "../http.js";
import { operation, type V1Context, type V1Operation } from "../types.js";

type TenantConnections = NonNullable<PanelTenant["connections"]>;

/** Deps de este recurso (`deps.v1.connections`). */
export type ConnectionsDeps = {
  /** Conexiones del consultorio; undefined = conexiones no configuradas. */
  open(businessId: string): Promise<TenantConnections | undefined>;
  /** Cookie de vínculo de /oauth/callback (`oauthBinding(origin)`). */
  bindingCookie(value: string, maxAgeSeconds: number): string;
  /** Conectar con bearer (D8); sin esto, `connect` con bearer responde 501. */
  app?: AppConnectDeps;
};

type AppCaller = { operatorId: string; businessId: string; sessionId: string };

export type AppConnectDeps = {
  start(
    caller: AppCaller,
    provider: ConnectionProvider,
    returnTo: AppConnectReturn,
    now: Date,
  ): Promise<
    { url: string; binding: string; expiresAt: string } | "connected" | null
  >;
  complete(
    caller: AppCaller,
    provider: ConnectionProvider,
    proof: { state: unknown; ticket: unknown; binding: unknown },
    now: Date,
  ): Promise<"connected" | "already" | "rejected" | "failed">;
};

/** Cuerpo con exactamente estas llaves, o 400. */
function exactly(body: Record<string, unknown>, keys: string[]) {
  const got = Object.keys(body);
  if (got.length !== keys.length || got.some((k) => !keys.includes(k)))
    throw new V1Error("bad_request");
}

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
    if (ctx.caller.via !== "cookie") {
      await connectWithBearer(ctx, deps, which);
      return;
    }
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

/**
 * Con bearer no hay cookie que ate el regreso al navegador: la solicitud se
 * ata a la operadora y a su sesión, y `binding` queda solo en el cliente
 * (DECISIONS.md, D8). `return` es una llave de la lista fija, nunca una URL.
 */
async function connectWithBearer(
  ctx: V1Context<"operator">,
  deps: ConnectionsDeps,
  which: ConnectionProvider,
) {
  const app = deps.app;
  const sessionId = ctx.caller.sessionId;
  if (!app || !sessionId)
    throw new V1Error(
      "not_implemented",
      "Conecta tu calendario desde el panel web por ahora.",
    );
  const body = await readJson(ctx);
  exactly(body, ["return"]);
  if (!isAppConnectReturn(body.return))
    throw new V1Error("bad_request", "return inválido.");
  await throttle(ctx, "default", ctx.caller.operatorId);
  const started = await app.start(
    {
      operatorId: ctx.caller.operatorId,
      businessId: ctx.caller.businessId,
      sessionId,
    },
    which,
    body.return,
    ctx.clock.date(),
  );
  if (started === "connected")
    throw new V1Error("conflict", "Ya está conectada.");
  if (!started) throw new V1Error("unavailable");
  send(ctx, 200, started);
}

// POST /v1/connections/{provider}/complete
export const completeProvider = operation<"operator">({
  operationId: "completeProvider",
  method: "POST",
  path: "/connections/{provider}/complete",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.connections);
    const which = provider(ctx.params.provider);
    const app = deps.app;
    if (!app) throw new V1Error("not_implemented");
    // Solo la sesión de la app que empezó puede completar; la cookie del
    // panel usa su propio regreso.
    const sessionId =
      ctx.caller.via === "bearer" ? ctx.caller.sessionId : undefined;
    if (!sessionId)
      throw new V1Error("conflict", "Esta conexión se completa desde la app.");
    const body = await readJson(ctx);
    exactly(body, ["state", "ticket", "binding"]);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const result = await app.complete(
      {
        operatorId: ctx.caller.operatorId,
        businessId: ctx.caller.businessId,
        sessionId,
      },
      which,
      { state: body.state, ticket: body.ticket, binding: body.binding },
      ctx.clock.date(),
    );
    if (result === "already")
      throw new V1Error("conflict", "Ya está conectada.");
    if (result === "rejected")
      throw new V1Error(
        "unprocessable",
        "La autorización venció o ya se usó. Vuelve a conectar.",
      );
    if (result === "failed")
      throw new V1Error(
        "unavailable",
        "Google no confirmó la conexión. Vuelve a conectar.",
      );
    const connections = await deps.open(ctx.caller.businessId);
    const item = (await connections?.list())?.find((c) => c.provider === which);
    send(ctx, 200, {
      connection: item ?? {
        provider: which,
        name: PANEL_PROVIDERS[which],
        state: "active",
      },
    });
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
  completeProvider,
  disconnectProvider,
];
