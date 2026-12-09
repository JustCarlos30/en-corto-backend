import { createSealedBoxCipher } from "@yacayo/adapter-cipher";
import {
  calendarSkill,
  createGoogleCalendarOAuth,
} from "@yacayo/adapter-google";
import {
  type ChatTask,
  type ConnectedSkill,
  type ConnectionOperation,
  type ConnectionStore,
  type TestMode,
  accessToken,
  describeConnections,
  disconnect,
  requestConnection,
} from "@yacayo/application";
import type { readWorkerConfig } from "@yacayo/config";

type Config = NonNullable<ReturnType<typeof readWorkerConfig>["connections"]>;

export type ConnectionFlows = ReturnType<typeof createConnectionFlows>;

/**
 * Lado worker de las conexiones OAuth (ADR 0015): emite el enlace, desconecta
 * y expone el calendario como skill de solo lectura. Único proceso con la
 * llave privada que descifra el refresh token.
 */
export function createConnectionFlows(
  config: Config,
  store: ConnectionStore,
  business: { businessId: string; origin: string },
  mode: TestMode,
) {
  const google = createGoogleCalendarOAuth({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: `${business.origin}/oauth/callback`,
  });
  const base = {
    store,
    provider: google,
    cipher: createSealedBoxCipher(config.keys),
    businessId: business.businessId,
    mode,
  };
  const sources: ConnectedSkill[] = [
    calendarSkill({
      token: () => accessToken({ ...base, now: () => new Date() }),
    }),
  ];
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
        return describeConnections(await store.list());
      if (op.kind === "disconnect")
        return disconnect({ ...base, operatorId: task.operatorId, now });
      return requestConnection({
        store,
        provider: op.provider,
        operatorId: task.operatorId,
        origin: business.origin,
        now,
      });
    },
  };
}
