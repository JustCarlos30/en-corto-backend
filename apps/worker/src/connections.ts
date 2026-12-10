import { createSealedBoxCipher } from "@yacayo/adapter-cipher";
import {
  createGoogleCalendarOAuth,
  googleCalendarMcp,
} from "@yacayo/adapter-google";
import { createMcpClient } from "@yacayo/adapter-mcp";
import {
  type ChatTask,
  type ConnectedSkill,
  type ConnectionOperation,
  type ConnectionStore,
  type McpCaller,
  type TestMode,
  accessToken,
  describeConnections,
  disconnect,
  mcpSkills,
  requestConnection,
} from "@yacayo/application";
import type { readWorkerConfig } from "@yacayo/config";

type Config = NonNullable<ReturnType<typeof readWorkerConfig>["connections"]>;

export type ConnectionFlows = ReturnType<typeof createConnectionFlows>;

/**
 * Lado worker de las conexiones (ADR 0015 y 0018): emite el enlace,
 * desconecta y expone cada servidor MCP conectado como skills de solo
 * lectura. Único proceso con la llave privada que descifra el refresh token.
 *
 * `requests` guarda los enlaces de un uso (plataforma); `connections` es el
 * consultorio de la operadora (ADR 0017): sus tokens no se mezclan.
 */
export function createConnectionFlows(
  config: Config,
  stores: { requests: ConnectionStore; connections: ConnectionStore },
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
  const sources: ConnectedSkill[] = mcpSkills(googleCalendarMcp, mcp, () =>
    accessToken({ ...base, now: () => new Date() }),
  );
  return {
    sources,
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
