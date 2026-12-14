// Composición de `deps.v1.chat` (DECISIONS.md, D6). main.ts la llama con el
// adaptador Mongo ya conectado al ámbito de la plataforma y el outbox de
// eventos; aquí no se lee configuración.
import type { EventOutbox } from "@encorto/application";
import type { ChatDeps } from "../routes/chat.js";

export async function composeChat(deps: {
  mongo: {
    openAppChat: () => Promise<Pick<ChatDeps, "history" | "queue">>;
  };
  events: EventOutbox;
}): Promise<ChatDeps> {
  const { history, queue } = await deps.mongo.openAppChat();
  return { history, queue, events: deps.events };
}
