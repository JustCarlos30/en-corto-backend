// Composición del chat de la app en el worker (DECISIONS.md, D6). main.ts la
// llama con el `operation` de siempre (el mismo que atiende WhatsApp: planner,
// herramientas y persona) y los stores de Mongo; aquí no se lee configuración.
import {
  type AppChatQueue,
  type AppChatTask,
  type AppSessionStore,
  type ChatHistoryStore,
  type ChatOperation,
  type ChatPlanInfo,
  type EventOutbox,
  processNextAppChatMessage,
  withChatHistory,
} from "@encorto/application";

const NOT_READY =
  "El asistente todavía no está activado. Escribe Ayuda por WhatsApp para ver los comandos.";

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
  /** El mismo `operation` del chat de WhatsApp; sin él, aviso fijo. */
  operation?: ChatOperation;
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  const authorized = async (task: AppChatTask, at: Date) => {
    if (!deps.hasOperator(task.operatorId)) return false;
    // Si la operadora cambió de consultorio, el mensaje no se atiende en otro.
    if (deps.businessOf(task.operatorId) !== task.businessId) return false;
    // Cookie del panel (sin sesión de la app): basta el registro.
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
    /**
     * Envuelve el `operation` de WhatsApp para que sus turnos también queden
     * en el historial (la app muestra una sola conversación).
     */
    recordWhatsApp: (whatsapp: ChatOperation): ChatOperation =>
      withChatHistory(whatsapp, {
        history: deps.stores.history,
        events: deps.events,
        businessOf: deps.businessOf,
        planInfo: deps.stores.planInfo,
        now,
      }),
  };
}
