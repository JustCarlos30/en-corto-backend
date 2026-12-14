import { createSealedBoxCipher } from "@encorto/adapter-cipher";
import {
  busyIntervals,
  createGoogleCalendarOAuth,
  googleCalendarMcp,
  listEventsRange,
} from "@encorto/adapter-google";
import { createMcpClient } from "@encorto/adapter-mcp";
import {
  accessToken,
  type ChatTask,
  type ConnectedSkill,
  type ConnectionCloseQueue,
  type ConnectionOperation,
  type ConnectionStore,
  describeConnections,
  disconnect,
  type McpCaller,
  mcpCalendarWriter,
  mcpSkills,
  processPanelDisconnects,
  requestConnection,
  type TestMode,
} from "@encorto/application";
import type { readWorkerConfig } from "@encorto/config";

type Config = NonNullable<ReturnType<typeof readWorkerConfig>["connections"]>;

export type ConnectionFlows = ReturnType<typeof createConnectionFlows>;

/**
 * Lado worker de las conexiones (ADR 0015 y 0018): emite el enlace,
 * desconecta, expone cada servidor MCP conectado como skills de lectura y
 * agenda citas solo cuando la operadora las aprueba. Único proceso con la llave privada que descifra el refresh token.
 *
 * `requests` guarda los enlaces de un uso (plataforma); `connections` es el
 * consultorio de la operadora (ADR 0017): sus tokens no se mezclan.
 * `queue` (opcional) son las desconexiones pedidas desde el panel web.
 */
export function createConnectionFlows(
  config: Config,
  stores: {
    requests: ConnectionStore;
    connections: ConnectionStore;
    queue?: ConnectionCloseQueue;
  },
  business: { businessId: string; origin: string },
  mode: TestMode,
  mcp: McpCaller = createMcpClient(),
) {
  const google = createGoogleCalendarOAuth({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: `${business.origin}/oauth/callback`,
  });
  const base = {
    store: stores.connections,
    provider: google,
    cipher: createSealedBoxCipher(config.keys),
    businessId: business.businessId,
    mode,
  };
  const token = () => accessToken({ ...base, now: () => new Date() });
  const sources: ConnectedSkill[] = mcpSkills(googleCalendarMcp, mcp, token);
  const calendar = mcpCalendarWriter(googleCalendarMcp, mcp, token);
  /** Intervalos ocupados entre dos días; null si no hay calendario conectado. */
  const busy = async (fromDay: string, toDay: string) => {
    const accessToken = await token();
    if (!accessToken) return null;
    try {
      const result = await mcp.callTool(
        googleCalendarMcp.url,
        "list_events",
        listEventsRange(fromDay, toDay),
        accessToken,
      );
      return result === "unauthorized" || result.isError
        ? null
        : busyIntervals(result.text);
    } catch {
      return null;
    }
  };
  const queue = stores.queue;
  return {
    sources,
    calendar,
    busy,
    /** Revoca las conexiones que la operadora quitó desde el panel. */
    disconnectRequested: async () =>
      queue
        ? processPanelDisconnects({ ...base, queue, now: () => new Date() })
        : 0,
    async handle(
      op: ConnectionOperation,
      task: ChatTask,
      allowed: () => Promise<boolean>,
    ): Promise<string> {
      if (!(await allowed())) return "Sesión vencida. Escribe Entrar.";
      const now = new Date();
      if (op.kind === "connections")
        return describeConnections(await stores.connections.list());
      if (op.kind === "disconnect")
        return disconnect({ ...base, operatorId: task.operatorId, now });
      // Comando escrito por la operadora: su mensaje es la aprobación.
      if (op.kind === "event")
        return calendar
          ? calendar.createEvent(op)
          : "Este calendario no acepta citas.";
      return requestConnection({
        store: stores.requests,
        provider: op.provider,
        operatorId: task.operatorId,
        origin: business.origin,
        now,
      });
    },
  };
}
