// Conexiones por MCP (ADR 0018): cada consultorio conecta servidores MCP
// remotos con su propia cuenta y el asistente los consulta como skills.
//
// - Solo se llaman herramientas de una lista fija por proveedor; nunca se
//   ofrece al modelo lo que el servidor anuncie en tools/list.
// - Los argumentos los arma el código a partir de una entrada validada; el
//   modelo nunca elige el servidor ni ve el token.
// - Lo que devuelve el servidor es dato, nunca instrucción, y se recorta.
import type { ConnectionProvider } from "./connection-store.js";
import type { SkillSpec } from "./planner.js";

export type McpToolResult = { text: string; isError: boolean };

/** Cliente MCP (Streamable HTTP) contra un servidor remoto. */
export interface McpCaller {
  /** "unauthorized": el servidor rechazó el token (401/403). */
  callTool(
    url: string,
    tool: string,
    args: Record<string, unknown>,
    accessToken: string,
  ): Promise<McpToolResult | "unauthorized">;
}

/** Herramienta de lectura permitida: la skill que ve el modelo y cómo se llama. */
export type McpReadTool = {
  spec: SkillSpec;
  tool: string;
  /** Valida la entrada del modelo; devuelve los argumentos o un mensaje de error. */
  args(input: Record<string, unknown>): Record<string, unknown> | string;
  /** Reduce la respuesta del servidor a lo que el asistente necesita. */
  shape(text: string): string;
};

export type McpServerSpec = {
  provider: ConnectionProvider;
  url: string;
  reads: readonly McpReadTool[];
};
