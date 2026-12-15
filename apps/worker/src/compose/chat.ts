// Composición del chat de la app en el worker (DECISIONS.md, D6). main.ts la
// llama con el `operation` del asistente (planner, herramientas y persona) y
// los stores de Mongo; aquí no se lee configuración.
import {
  type AppChatDenial,
  type AppChatQueue,
  type AppChatTask,
  type AppSessionStore,
  type ChatHistoryStore,
  type ChatOperation,
  type ChatPlanInfo,
  type EventOutbox,
  type OperatorRegistry,
  processNextAppChatMessage,
} from "@encorto/application";

const NOT_READY = "El asistente todavía no está activado en este consultorio.";

type MaybePromise<T> = T | Promise<T>;

/**
 * Operadora y consultorio para revalidar el chat: el registro en memoria y,
 * si aún no la conoce, la cuenta en Mongo (`lookup`). Una cuenta que el api
 * acaba de activar (`POST /v1/signup/confirm`) llega al registro del worker
 * hasta el siguiente refresco; sin esto, su primer mensaje se negaba y
 * quedaba `failed`.
 */
export function registryAccess(
  registry: Pick<OperatorRegistry, "lookup"> | undefined,
  platformBusinessId: string,
) {
  return {
    hasOperator: async (id: string) => Boolean(await registry?.lookup(id)),
    businessOf: async (id: string) =>
      (await registry?.lookup(id))?.businessId ?? platformBusinessId,
  };
}

export function composeAppChat(deps: {
  stores: {
    history: ChatHistoryStore;
    queue: AppChatQueue;
    planInfo: ChatPlanInfo;
  };
  events: EventOutbox;
  /** Para revalidar la sesión de la app al procesar. */
  appSessions: Pick<AppSessionStore, "list">;
  /** Operadora activa en el registro (fijas y cuentas). */
  hasOperator: (operatorId: string) => MaybePromise<boolean>;
  /** Consultorio actual de la operadora (registro o plataforma). */
  businessOf: (operatorId: string) => MaybePromise<string | undefined>;
  /** El `operation` del asistente; sin él, aviso fijo. */
  operation?: ChatOperation;
  now?: () => Date;
  /** Línea por mensaje fallido (motivo estable, sin datos); ver app-chat.ts. */
  log?: (line: string) => void;
}) {
  const now = deps.now ?? (() => new Date());
  const authorized = async (
    task: AppChatTask,
    at: Date,
  ): Promise<true | AppChatDenial> => {
    if (!(await deps.hasOperator(task.operatorId))) return "operator";
    // Si la operadora cambió de consultorio, el mensaje no se atiende en otro.
    if ((await deps.businessOf(task.operatorId)) !== task.businessId)
      return "business";
    // Cookie de sesión del dashboard (sin sesión de la app): basta el registro.
    if (!task.sessionId) return true;
    const sessions = await deps.appSessions.list(task.operatorId, at);
    return sessions.some(
      (s) => s.id === task.sessionId && s.scope === "operator",
    )
      ? true
      : "session";
  };
  const operation: ChatOperation = deps.operation ?? (async () => NOT_READY);
  return {
    /** Tarea del bucle del worker (`runWorker({ processAppChat })`). */
    processAppChat: () =>
      processNextAppChatMessage({
        queue: deps.stores.queue,
        history: deps.stores.history,
        events: deps.events,
        authorized,
        operation,
        planInfo: deps.stores.planInfo,
        now,
        ...(deps.log ? { log: deps.log } : {}),
      }),
  };
}
