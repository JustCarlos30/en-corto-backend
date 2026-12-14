// /v1 · Conexiones MCP (espejo del panel, ADR 0018).
// Contrato: docs/api/openapi.yaml. Reutilizar `PanelTenant.connections`. Desconectar solo encola (el worker revoca).
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.connections`); las define quien lo implemente. */
export type ConnectionsDeps = Record<string, never>;

// GET /v1/connections
export const listConnections = operation<"operator">({
  operationId: "listConnections",
  method: "GET",
  path: "/connections",
  auth: "operator",
  handler: async () => notImplemented(),
});

// POST /v1/connections/{provider}/connect
export const connectProvider = operation<"operator">({
  operationId: "connectProvider",
  method: "POST",
  path: "/connections/{provider}/connect",
  auth: "operator",
  handler: async () => notImplemented(),
});

// POST /v1/connections/{provider}/disconnect
export const disconnectProvider = operation<"operator">({
  operationId: "disconnectProvider",
  method: "POST",
  path: "/connections/{provider}/disconnect",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const connectionsOperations: V1Operation[] = [
  listConnections,
  connectProvider,
  disconnectProvider,
];
