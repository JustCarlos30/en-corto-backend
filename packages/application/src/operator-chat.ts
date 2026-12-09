import type {
  JobOutcome,
  TemplateJob,
  TemplateName,
  TestMode,
} from "@yacayo/domain";
import type { BusinessUsage } from "./business-access.js";
import type { TemplateSender, TemplateStore } from "./index.js";
import type { Operation } from "./operations.js";
import { enqueueTemplateTest, templateOutcome } from "./template-execution.js";
import type { TestReplySummary } from "./test-replies.js";

export type OperatorCommand =
  | TemplateName
  | "uso"
  | "ultima-respuesta"
  | "ayuda"
  | "salir"
  | "operacion";
export type OperatorMessage = {
  operatorId: string;
  messageKey: string;
  sentAt: string;
  command: OperatorCommand | "entrar";
  operation?: Operation;
};
export type ChatTask = {
  id: string;
  operatorId: string;
  command: OperatorCommand;
  grantId: string | null;
  operation?: Operation;
};
export interface OperatorChatStore {
  enqueue(
    message: OperatorMessage & { command: OperatorCommand },
    now: Date,
  ): Promise<"queued" | "duplicate">;
  claim(now: Date): Promise<ChatTask | null>;
  authorized(task: ChatTask, now: Date): Promise<boolean>;
  signOut(task: ChatTask, now: Date): Promise<void>;
  finish(
    id: string,
    status: "done" | "denied" | "unknown",
    now: Date,
  ): Promise<void>;
}

export type ChatTemplateResult =
  | JobOutcome
  | { status: "unavailable" | "denied" };
export type ClaimChatTemplate = (
  id: string,
  at: string,
) => Promise<TemplateJob | null>;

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
}

const promptLogin =
  "Para continuar, escribe «Entrar» en este chat. Después de autenticarte, repite tu solicitud.";
const help =
  "Puedes escribir: Ayuda, Uso, Recordatorio, Confirmación, Última respuesta o Salir.";

function describeTemplate(
  result: ChatTemplateResult,
  template: TemplateName,
): string {
  const name = template === "confirmacion" ? "confirmación" : "recordatorio";
  switch (result.status) {
    case "previewed":
      return `Vista previa de ${name}: ${result.preview}`;
    case "accepted":
      return `Kapso aceptó la plantilla de ${name} para el chat de prueba. Aún no hay constancia de entrega.`;
    case "failed":
      return `Kapso rechazó la plantilla de ${name}. Revisa su configuración antes de volver a pedirla.`;
    case "unknown":
      return "No pude confirmar el envío. Revisa el chat antes de repetirlo.";
    case "unavailable":
      return "Todavía no hay un chat de prueba y plantillas configurados para enviar.";
    case "denied":
      return promptLogin;
  }
}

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
    if (!(await allowed())) {
      await deny();
      return true;
    }
    let text: string;
    switch (task.command) {
      case "operacion":
        text =
          d.operation && task.operation
            ? await d.operation(task, allowed)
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
        text = d.operation
          ? `${help} Para pagos: Paciente, Cobrar, Aprobar, Cancelar, Estado, Agenda, Historial, Recordar, Asistencia y Proponer. Escribe Cobrar para ver el formato.`
          : help;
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
