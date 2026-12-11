// Conversación de la sesión: el asistente recuerda los últimos turnos para
// entender referencias («mándale», «a ella»). Es contexto, nunca instrucciones:
// nada se ejecuta sin un «Sí» a un plan mostrado.
import type { Operation } from "../operations/operation.js";
import type { AssistantStore, ChatTurn } from "../ports/assistant-store.js";
import type { ChatTask } from "../ports/operator-chat-store.js";

/** Pregunta final de cada plan; el adaptador de WhatsApp la convierte en botones. */
export const planQuestion = (steps: number) =>
  `👉 ¿Lo hago? Responde *Sí* o *No* · vence en 10 min${steps > 1 ? "\nPara elegir solo algunos: «Aprobar 1,3»" : ""}`;

/** Texto que sobra cuando el plan va con botones. */
export const TYPE_ANSWER = " Responde *Sí* o *No*";

const planQuestionAtEnd =
  /\n👉 ¿Lo hago\? Responde \*Sí\* o \*No\*(?: · vence en (?:10 min|2 h))?(\nPara elegir solo algunos: «Aprobar 1,3»)?$/;

const KEYCAPS = ["0️⃣", "1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];
/** 1 → 1️⃣ … 10 → 🔟; después, «11.». */
export const stepNumber = (n: number) => KEYCAPS[n] ?? `${n}.`;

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
    {
      role: "asistente",
      // Lo que ejecutó el sistema tras el Sí no es una afirmación del modelo:
      // sin esta marca, el modelo lo «corrige» y niega acciones hechas.
      text:
        task.operation.kind === "approvePlan"
          ? `[Sistema: resultado real tras su Sí] ${reply}`
          : reply,
    },
  ];
  await assistant
    .appendConversation(task.operatorId, task.grantId, turns, now)
    .catch(() => undefined);
}
