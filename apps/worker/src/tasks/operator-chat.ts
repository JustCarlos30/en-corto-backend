import { processNextOperatorCommand } from "@encorto/application";

type CommandDeps = Parameters<typeof processNextOperatorCommand>[0];

// Contesta, una vez por ventana, dónde está la app a quien escribe al
// WhatsApp del consultorio (operadora o número sin cita abierta).
export function createOperatorChatTask(
  deps: Omit<CommandDeps, "now">,
): () => Promise<boolean> {
  return () => processNextOperatorCommand({ ...deps, now: () => new Date() });
}
