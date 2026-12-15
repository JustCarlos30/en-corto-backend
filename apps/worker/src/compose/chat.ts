// Composición del chat de la app en el worker (DECISIONS.md, D6). main.ts la
// llama con el `operation` del asistente (planner, herramientas y persona) y
// los stores de Mongo; aquí no se lee configuración.
import {
  type AppChatQueue,
  type AppChatTask,
  type AppSessionStore,
  type ChatHistoryStore,
  type ChatOperation,
  type ChatPlanInfo,
  type EventOutbox,
  processNextAppChatMessage,
} from "@encorto/application";

const NOT_READY = "El asistente todavía no está activado en este consultorio.";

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
  hasOperator: (operatorId: string) => boolean;
  /** Consultorio actual de la operadora (registro o plataforma). */
  businessOf: (operatorId: string) => string | undefined;
  /** El `operation` del asistente; sin él, aviso fijo. */
  operation?: ChatOperation;
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  const authorized = async (task: AppChatTask, at: Date) => {
    if (!deps.hasOperator(task.operatorId)) return false;
    // Si la operadora cambió de consultorio, el mensaje no se atiende en otro.
    if (deps.businessOf(task.operatorId) !== task.businessId) return false;
    // Cookie de sesión del dashboard (sin sesión de la app): basta el registro.
    if (!task.sessionId) return true;
    const sessions = await deps.appSessions.list(task.operatorId, at);
    return sessions.some(
      (s) => s.id === task.sessionId && s.scope === "operator",
    );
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
      }),
  };
}
