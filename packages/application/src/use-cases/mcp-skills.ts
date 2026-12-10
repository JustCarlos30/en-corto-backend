// Skills de solo lectura sobre un servidor MCP conectado (ADR 0018).
import { providerLabel } from "../ports/connection-store.js";
import type { McpCaller, McpServerSpec } from "../ports/mcp.js";
import type { ConnectedSkill } from "../ports/oauth-provider.js";

/** Tope de lo que una herramienta MCP le devuelve al modelo. */
export const MCP_RESULT_MAX = 4000;

/**
 * Convierte la lista fija de herramientas de un servidor en skills. Cada
 * llamada pide un access token nuevo (nunca se guarda) y recorta la respuesta.
 */
export function mcpSkills(
  server: McpServerSpec,
  caller: McpCaller,
  token: () => Promise<string | null>,
): ConnectedSkill[] {
  const label = providerLabel(server.provider);
  return server.reads.map((read) => ({
    spec: read.spec,
    async run(input) {
      const args = read.args(
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {},
      );
      if (typeof args === "string") return args;
      const accessToken = await token();
      if (!accessToken)
        return `${label} no está conectado o venció. La operadora puede escribir Conectar ${label}.`;
      const result = await caller.callTool(
        server.url,
        read.tool,
        args,
        accessToken,
      );
      if (result === "unauthorized")
        return `${label} está conectado, pero el proveedor rechazó la consulta. La operadora puede escribir Desconectar ${label} y volver a conectar.`;
      if (result.isError) return `${label} no pudo responder esa consulta.`;
      return read.shape(result.text).slice(0, MCP_RESULT_MAX);
    },
  }));
}
