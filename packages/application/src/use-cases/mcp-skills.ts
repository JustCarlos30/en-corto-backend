// Skills de lectura y la escritura aprobada sobre un servidor MCP (ADR 0018).
import { formatWhen } from "../operations/handlers/drafts.js";
import { providerLabel } from "../ports/connection-store.js";
import type {
  CalendarPlacement,
  CalendarWriter,
  McpCaller,
  McpServerSpec,
} from "../ports/mcp.js";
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

/**
 * Escritura de citas. Solo la usan los pasos que la operadora aprobó y el
 * comando `Evento` que ella escribe; nunca el loop del modelo.
 */
export function mcpCalendarWriter(
  server: McpServerSpec,
  caller: McpCaller,
  token: () => Promise<string | null>,
): CalendarWriter | undefined {
  const write = server.createEvent;
  if (!write) return undefined;
  const label = providerLabel(server.provider);
  const place = async (
    event: Parameters<CalendarWriter["createEvent"]>[0],
  ): Promise<CalendarPlacement> => {
    const accessToken = await token().catch(() => null);
    if (!accessToken) return { status: "disconnected" };
    let result: Awaited<ReturnType<McpCaller["callTool"]>>;
    try {
      result = await caller.callTool(
        server.url,
        write.tool,
        write.args(event),
        accessToken,
      );
    } catch {
      return { status: "unreachable" };
    }
    if (result === "unauthorized") return { status: "unauthorized" };
    if (result.isError) return { status: "failed" };
    const id = write.eventId?.(result.text) ?? "";
    return id ? { status: "created", id } : { status: "created" };
  };
  return {
    place,
    async createEvent(event) {
      const placed = await place(event);
      if (placed.status === "disconnected")
        return `📅 ${label} no está conectado o venció; no agendé *${event.title}*. Escribe Conectar ${label}.`;
      if (placed.status === "unreachable")
        return `📅 ${label} no respondió; no agendé *${event.title}*. Inténtalo de nuevo.`;
      if (placed.status === "unauthorized")
        return `📅 ${label} rechazó el permiso para agendar *${event.title}*. Escribe Desconectar ${label} y vuelve a conectar.`;
      return placed.status === "failed"
        ? `📅 ${label} no aceptó la cita *${event.title}*; no se agendó.`
        : `📅 Agendé *${event.title}* · ${formatWhen(event.start)} en tu ${label}.`;
    },
  };
}
