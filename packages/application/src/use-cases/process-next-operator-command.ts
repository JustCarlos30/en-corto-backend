import type { TestMode } from "@encorto/domain";
import { isWebLoginOperation } from "../operations/operation.js";
import type { BusinessUsage } from "../ports/business-auth-store.js";
import type {
  ChatTask,
  ClaimChatTemplate,
  OperatorChatStore,
} from "../ports/operator-chat-store.js";
import type { TemplateSender } from "../ports/template-sender.js";
import type { TemplateStore } from "../ports/template-store.js";
import type { TestReplySummary } from "../ports/test-reply-store.js";
import { enqueueTemplateTest } from "./enqueue-template-test.js";
import {
  describeTemplate,
  help,
  promptLogin,
  webHelp,
} from "./operator-chat-replies.js";
import { templateOutcome } from "./template-outcome.js";

interface ChatDependencies {
  chat: OperatorChatStore;
  mode: TestMode;
  templates: TemplateStore;
  claimTemplate: ClaimChatTemplate;
  sender: TemplateSender | null;
  hasPatient: boolean;
  hasOperator: (id: string) => boolean;
  usage: () => Promise<BusinessUsage>;
  latestReply: () => Promise<TestReplySummary | null>;
  reply: (operatorId: string, commandId: string, text: string) => Promise<void>;
  now: () => Date;
  operation?: (
    task: ChatTask,
    allowed: () => Promise<boolean>,
  ) => Promise<string>;
  /** «Escribiendo…» mientras se prepara la respuesta; si falla, no importa. */
  typing?: (task: ChatTask) => Promise<void>;
  /** Número sin cuenta (ADR 0017): contesta el agente prospecto, sin sesión. */
  prospect?: (task: ChatTask) => Promise<string>;
  /**
   * Entrar a la web con Google (ADR 0020): vincular, desvincular y confirmar.
   * Exige la sesión del chat, como cualquier operación.
   */
  webLogin?: {
    /** Dirección del panel, para la Ayuda: «Entrar con Google en …/panel». */
    panel: string;
    handle: (task: ChatTask) => Promise<string>;
  };
  /**
   * OPERATOR_WHATSAPP=pointer: el WhatsApp es solo para pacientes. Nada de lo
   * que llegue aquí se interpreta (ni asistente, ni comandos, ni prospecto,
   * ni LLM): se contesta una sola vez por ventana dónde está la app.
   */
  pointer?: {
    /** Reserva atómica por remitente (ver OperatorChatStore.reservePointer). */
    reserve: (operatorId: string, now: Date) => Promise<boolean>;
    /** Para una operadora registrada: dónde está la app. */
    operator: string;
    /** Para un número sin cuenta (puede ser un paciente sin cita abierta). */
    stranger: string;
  };
}

/**
 * Cola de la operadora por WhatsApp (`operator_chat_commands`).
 * @deprecated Con `full`, comandos y asistente por WhatsApp; con `pointer`,
 * solo la respuesta «la app está en…». El camino `full` se retira al encender
 * `pointer` en producción (ver docs/deuda.md).
 */
export async function processNextOperatorCommand(
  d: ChatDependencies,
): Promise<boolean> {
  const task = await d.chat.claim(d.now());
  if (!task) return false;
  const allowed = async () =>
    d.hasOperator(task.operatorId) &&
    !!task.grantId &&
    (await d.chat.authorized(task, d.now()));
  const deliver = (text: string) => d.reply(task.operatorId, task.id, text);
  const deny = async () => {
    if (d.hasOperator(task.operatorId)) await deliver(promptLogin);
    await d.chat.finish(task.id, "denied", d.now());
  };
  try {
    if (d.pointer) {
      if (await d.pointer.reserve(task.operatorId, d.now()))
        await deliver(
          d.hasOperator(task.operatorId)
            ? d.pointer.operator
            : d.pointer.stranger,
        );
      await d.chat.finish(task.id, "done", d.now());
      return true;
    }
    if (d.prospect && !d.hasOperator(task.operatorId)) {
      if (d.typing) void d.typing(task).catch(() => undefined);
      await deliver(await d.prospect(task));
      await d.chat.finish(task.id, "done", d.now());
      return true;
    }
    if (!(await allowed())) {
      await deny();
      return true;
    }
    let text: string;
    if (task.command === "operacion" && d.typing)
      void d.typing(task).catch(() => undefined);
    switch (task.command) {
      case "operacion":
        text =
          d.webLogin && isWebLoginOperation(task.operation)
            ? await d.webLogin.handle(task)
            : d.operation && task.operation
              ? await d.operation(task, allowed)
              : task.operation?.kind === "proposal"
                ? "El asistente todavía no está activado. Escribe Ayuda para ver los comandos."
                : "Pagos no configurados. Consulta Ayuda.";
        break;
      case "salir":
        await d.chat.signOut(task, d.now());
        if (d.hasOperator(task.operatorId))
          await deliver(
            "Sesión cerrada. Cuando quieras volver, escribe «Entrar».",
          );
        await d.chat.finish(task.id, "done", d.now());
        return true;
      case "ayuda":
        text = `${
          d.operation
            ? `${help} Para pagos: Paciente, Cobrar, Aprobar, Cancelar, Estado, Agenda, Historial, Recordar, Asistencia y Proponer. Escribe Cobrar para ver el formato.`
            : help
        }${d.webLogin ? webHelp(d.webLogin.panel) : ""}`;
        break;
      case "uso": {
        const data = await d.usage();
        text = `Solicitudes: ${data.templateRequests}. Aceptadas por Kapso: ${data.acceptedTemplates}. Respuestas únicas: ${data.replies}.`;
        break;
      }
      case "ultima-respuesta": {
        const last = await d.latestReply();
        text = last
          ? `Última respuesta: ${last.choice}. Recibida: ${last.receivedAt}.`
          : "Todavía no hay respuestas del chat de prueba.";
        break;
      }
      case "recordatorio":
      case "confirmacion": {
        if (!d.hasPatient || (d.mode === "live" && !d.sender)) {
          text = describeTemplate({ status: "unavailable" }, task.command);
          break;
        }
        await enqueueTemplateTest(
          d.templates,
          task.command,
          d.mode,
          task.id,
          d.now().toISOString(),
          task.operatorId,
        );
        const job = await d.claimTemplate(task.id, d.now().toISOString());
        if (
          !job ||
          job.id !== task.id ||
          job.operatorId !== task.operatorId ||
          job.template !== task.command ||
          job.mode !== d.mode
        )
          throw new Error("Trabajo no reclamado");
        if (!(await allowed())) {
          await d.templates.finish(
            job.id,
            { status: "failed" },
            d.now().toISOString(),
          );
          await deny();
          return true;
        }
        const result = await templateOutcome(job.template, d.mode, d.sender);
        await d.templates.finish(job.id, result, d.now().toISOString());
        text = describeTemplate(result, job.template);
        break;
      }
    }
    // Reads can race logout too. Do not disclose enterprise data to a revoked chat.
    if (!(await allowed())) {
      await deny();
      return true;
    }
    await deliver(text);
    await d.chat.finish(task.id, "done", d.now());
    return true;
  } catch {
    // A provider write may already have happened: never claim this command again.
    await d.chat.finish(task.id, "unknown", d.now());
    throw new Error("No se pudo completar el comando de WhatsApp");
  }
}
