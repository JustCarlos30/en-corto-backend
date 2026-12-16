// Chat con el asistente desde la app y su historial durable (DECISIONS.md, D6).
// La app es otro canal del mismo asistente: mismo planner, misma persona,
// mismas herramientas y la misma regla de que nada se ejecuta sin aprobar un
// plan. Lo que cambia es el transporte: la respuesta va al historial y al
// outbox de eventos, nunca a WhatsApp.
import type { ChatMessage } from "@encorto/domain";
import type { AppChatQueue, AppChatTask } from "../ports/app-chat-queue.js";
import type { ChatHistoryStore } from "../ports/chat-history-store.js";
import type { EventOutbox } from "../ports/event-outbox.js";
import type { ChatTask } from "../ports/operator-chat-store.js";
import { errorTag } from "./log-line.js";
import { planIdFor } from "./plan-from-message.js";

/**
 * Por qué no se atiende un mensaje al procesarlo: la operadora ya no está
 * activa, cambió de consultorio o su sesión de la app terminó.
 */
export type AppChatDenial = "operator" | "business" | "session";

/** Respuesta asíncrona del asistente a una tarea del chat (como en WhatsApp). */
export type ChatOperation = (
  task: ChatTask,
  allowed: () => Promise<boolean>,
) => Promise<string>;

/** Plan guardado por una tarea: lo mínimo para `plan.created`. */
export type ChatPlanInfo = (
  businessId: string,
  operatorId: string,
  planId: string,
) => Promise<{ steps: number; expiresAt: string } | null>;

type Caller = {
  businessId: string;
  operatorId: string;
  sessionId?: string;
};

/**
 * POST /v1/chat/messages: guarda el mensaje (idempotente por `clientId`),
 * lo encola para el worker y avisa a las otras pantallas de la operadora.
 * El texto ya viene validado (`validChatText`).
 */
export async function sendAppChatMessage(d: {
  history: ChatHistoryStore;
  queue: AppChatQueue;
  events: EventOutbox;
  caller: Caller;
  text: string;
  clientId?: string;
  now: Date;
}): Promise<ChatMessage> {
  const draft: Omit<ChatMessage, "id"> = {
    businessId: d.caller.businessId,
    operatorId: d.caller.operatorId,
    role: "operadora",
    channel: "app",
    text: d.text,
    status: "queued",
    at: d.now.toISOString(),
  };
  const { message, created } = d.clientId
    ? await d.history.appendOnce(draft, d.clientId, d.now)
    : { message: await d.history.append(draft, d.now), created: true };
  // Reintento con el mismo clientId: no se encola otra vez.
  if (!created) return message;
  try {
    await d.queue.enqueue(
      {
        businessId: d.caller.businessId,
        operatorId: d.caller.operatorId,
        ...(d.caller.sessionId ? { sessionId: d.caller.sessionId } : {}),
        historyId: message.id,
        text: d.text,
      },
      d.now,
    );
  } catch (error) {
    await d.history
      .setStatus(message.businessId, message.id, "failed", d.now)
      .catch(() => undefined);
    throw error;
  }
  await publishMessage(d.events, message, d.now);
  return message;
}

/**
 * Worker: atiende el siguiente mensaje de la app con el mismo asistente que
 * WhatsApp. La respuesta (y el plan, si propuso pasos) va al historial y al
 * outbox. Devuelve false si no había nada.
 */
export async function processNextAppChatMessage(d: {
  queue: AppChatQueue;
  history: ChatHistoryStore;
  events: EventOutbox;
  /**
   * Revalida al procesar (no basta con que la sesión valiera al encolar):
   * operadora activa del mismo consultorio y, si vino con sesión de la app,
   * esa sesión sigue vigente. `true` = se atiende; si no, el motivo
   * (`false` = sin motivo conocido).
   */
  authorized: (
    task: AppChatTask,
    now: Date,
  ) => Promise<boolean | AppChatDenial>;
  operation: ChatOperation;
  planInfo?: ChatPlanInfo;
  now: () => Date;
  /**
   * Una línea por mensaje que queda `failed`, con un motivo estable y la
   * clase del error; nunca el texto, teléfonos ni tokens. Por omisión,
   * `console.error`.
   */
  log?: (line: string) => void;
}): Promise<boolean> {
  const task = await d.queue.claim(d.now());
  if (!task) return false;
  const log = d.log ?? ((line: string) => console.error(line));
  let denial: AppChatDenial | "unknown" = "unknown";
  const allowed = async () => {
    const result = await d.authorized(task, d.now());
    if (result === true) return true;
    denial = result === false ? "unknown" : result;
    return false;
  };
  const fail = async (status: "denied" | "unknown") => {
    await d.history
      .setStatus(task.businessId, task.historyId, "failed", d.now())
      .catch(() => undefined);
    await d.queue.finish(task.id, status, d.now());
  };
  const denied = async () => {
    log(`App chat message failed: reason=denied_${denial}`);
    await fail("denied");
  };
  try {
    if (!(await allowed())) {
      await denied();
      return true;
    }
    const chatTask: ChatTask = {
      id: task.id,
      operatorId: task.operatorId,
      command: "operacion",
      // La sesión de la app hace el papel del grantId para el contexto del
      // modelo (8 turnos, 30 min). Sin sesión (cookie del panel) no hay
      // contexto: cada mensaje empieza de cero.
      grantId: task.sessionId ? `app:${task.sessionId}` : null,
      // Siempre texto libre: el planner propone y nada se ejecuta sin
      // aprobar el plan (POST /v1/plans/{id}/approve o «Sí» por WhatsApp).
      operation: { kind: "proposal", text: task.text },
    };
    const reply = await d.operation(chatTask, allowed);
    // La sesión pudo cerrarse mientras pensaba: no se revela nada.
    if (!(await allowed())) {
      await denied();
      return true;
    }
    const planId = planIdFor(task.id);
    const plan = d.planInfo
      ? await d
          .planInfo(task.businessId, task.operatorId, planId)
          .catch(() => null)
      : null;
    const now = d.now();
    const saved = await d.history.append(
      {
        businessId: task.businessId,
        operatorId: task.operatorId,
        role: "asistente",
        channel: "app",
        text: reply,
        ...(plan ? { planId } : {}),
        at: now.toISOString(),
      },
      now,
    );
    await d.history.setStatus(task.businessId, task.historyId, "done", now);
    await publishMessage(d.events, saved, now);
    if (plan) await publishPlan(d.events, task, planId, plan, now);
    await d.queue.finish(task.id, "done", d.now());
    return true;
  } catch (error) {
    log(`App chat message failed: reason=error ${errorTag(error)}`);
    // Una herramienta pudo haber escrito ya: nunca se vuelve a reclamar.
    await fail("unknown").catch(() => undefined);
    throw new Error("No se pudo completar el mensaje de la app");
  }
}

// Los eventos son un aviso: el historial es la fuente de verdad y la app
// recarga por REST. Un fallo del outbox no deshace lo guardado.
async function publishMessage(
  events: EventOutbox,
  message: ChatMessage,
  now: Date,
) {
  await events
    .publish(
      {
        businessId: message.businessId,
        operatorId: message.operatorId,
        type: "chat.message",
        data: { messageId: message.id, role: message.role },
      },
      now,
    )
    .catch(() => undefined);
}

async function publishPlan(
  events: EventOutbox,
  who: { businessId: string; operatorId: string },
  planId: string,
  plan: { steps: number; expiresAt: string },
  now: Date,
) {
  await events
    .publish(
      {
        businessId: who.businessId,
        operatorId: who.operatorId,
        type: "plan.created",
        data: { planId, steps: plan.steps, expiresAt: plan.expiresAt },
      },
      now,
    )
    .catch(() => undefined);
}

/** Forma pública de un mensaje (sin businessId ni operatorId). */
export const chatMessageWire = (m: ChatMessage) => ({
  id: m.id,
  role: m.role,
  channel: m.channel,
  text: m.text,
  ...(m.agent ? { agent: m.agent } : {}),
  ...(m.planId ? { planId: m.planId } : {}),
  ...(m.status ? { status: m.status } : {}),
  at: m.at,
});
