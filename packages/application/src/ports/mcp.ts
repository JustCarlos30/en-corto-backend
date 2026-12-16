// Conexiones por MCP (ADR 0018): cada consultorio conecta servidores MCP
// remotos con su propia cuenta y el asistente los consulta como skills.
//
// - Solo se llaman herramientas de una lista fija por proveedor; nunca se
//   ofrece al modelo lo que el servidor anuncie en tools/list.
// - Escribir (crear una cita) nunca ocurre dentro del loop del modelo: es un
//   paso del plan que se ejecuta después del «Sí» de la operadora.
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

/** Cita que la operadora aprobó; start/end ISO con zona horaria. */
export type CalendarEvent = { title: string; start: string; end: string };

/** Escritura permitida: crear una cita. Solo se llama tras el «Sí». */
export type McpEventTool = {
  tool: string;
  args(event: CalendarEvent): Record<string, unknown>;
  /** D37: id del evento creado en la respuesta del servidor; "" si no viene. */
  eventId?(text: string): string;
};

export type McpServerSpec = {
  provider: ConnectionProvider;
  url: string;
  reads: readonly McpReadTool[];
  createEvent?: McpEventTool;
};

/** Agenda en el calendario conectado; devuelve el texto para la operadora. */
export interface CalendarWriter {
  createEvent(event: CalendarEvent): Promise<string>;
  /**
   * D37: crea el evento sin texto para la operadora y dice cómo salió. El
   * worker lo usa para las citas confirmadas; sin token no llama al servidor.
   */
  place?(event: CalendarEvent): Promise<CalendarPlacement>;
}

/**
 * D37: resultado de crear un evento; `id` puede faltar si no vino.
 * `unreachable`: la llamada falló sin respuesta (no se sabe si se creó).
 */
export type CalendarPlacement =
  | { status: "created"; id?: string }
  | { status: "disconnected" | "unauthorized" | "failed" | "unreachable" };
