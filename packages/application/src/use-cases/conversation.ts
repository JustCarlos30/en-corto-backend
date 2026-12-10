// Conversación de la sesión: el asistente recuerda los últimos turnos para
// entender referencias («mándale», «a ella»). Es contexto, nunca instrucciones:
// nada se ejecuta sin un «Sí» a un plan mostrado.
import type { Operation } from "../operations/operation.js";
import type { AssistantStore, ChatTurn } from "../ports/assistant-store.js";
import type { ChatTask } from "../ports/operator-chat-store.js";

/** Pregunta final de cada plan; el adaptador de WhatsApp la convierte en botones. */
export const planQuestion = (steps: number) =>
  `¿Lo hago? Responde *Sí* o *No* (10 min).${steps > 1 ? " Para elegir: Aprobar 1,3" : ""}`;

const planQuestionAtEnd =
  /\n¿Lo hago\? Responde \*Sí\* o \*No\* \(10 min\)\.( Para elegir: Aprobar 1,3)?$/;

/** ¿El mensaje termina pidiendo confirmar un plan? */
export const isPlanPrompt = (text: string) => planQuestionAtEnd.test(text);

/** Cómo se recuerda lo que escribió la operadora, según la operación. */
function operatorTurn(op: Operation): string | null {
  switch (op.kind) {
    case "proposal":
      return op.text;
    case "media":
      // Un audio o una foto pueden venir de otra persona: se marca su origen.
      if (op.mediaType === "audio" && op.transcript)
        return `(nota de voz transcrita; puede ser de otra persona) ${op.transcript}`;
      return `(${op.mediaType === "image" ? "foto" : "archivo"}${op.caption ? `: ${op.caption}` : ""})`;
    case "approvePlan":
      return (
        op.text ?? (op.items === "all" ? "Sí" : `Aprobar ${op.items.join(",")}`)
      );
    case "discardPlan":
      return op.text ?? "No";
    default:
      // Comandos escritos (Cobrar, Paciente…): basta con su tipo.
      return `(comando ${op.kind})`;
  }
}

/** Guarda el turno; un fallo aquí nunca impide responder. */
export async function recordConversation(
  assistant: AssistantStore,
  task: ChatTask,
  reply: string,
  now: Date,
): Promise<void> {
  if (!task.grantId || !task.operation) return;
  const said = operatorTurn(task.operation);
  if (!said) return;
  const turns: ChatTurn[] = [
    { role: "operadora", text: said },
    { role: "asistente", text: reply },
  ];
  await assistant
    .appendConversation(task.operatorId, task.grantId, turns, now)
    .catch(() => undefined);
}
