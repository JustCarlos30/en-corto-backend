import {
  type AppSession,
  memoryAppChatQueue,
  memoryChatHistory,
  memoryEventOutbox,
} from "@encorto/application";
import { describe, expect, it } from "vitest";
import { composeAppChat } from "./chat.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");

function setup(over: { business?: string; active?: boolean } = {}) {
  const stores = {
    history: memoryChatHistory(),
    queue: memoryAppChatQueue(),
    planInfo: async () => null,
  };
  const events = memoryEventOutbox();
  const sessions: AppSession[] = [
    {
      id: "s-1",
      operatorId: "op-1",
      scope: "operator",
    } as AppSession,
  ];
  const replies: string[] = [];
  const chat = composeAppChat({
    stores,
    events,
    appSessions: { list: async (id) => (id === "op-1" ? sessions : []) },
    hasOperator: (id) => (over.active ?? true) && id === "op-1",
    businessOf: () => over.business ?? "biz-1",
    operation: async (task) => {
      replies.push(task.operation?.kind ?? "");
      return "respuesta";
    },
    now: () => NOW,
  });
  const enqueue = (sessionId?: string) =>
    stores.queue.enqueue(
      {
        businessId: "biz-1",
        operatorId: "op-1",
        ...(sessionId ? { sessionId } : {}),
        historyId: `h-${sessionId}`,
        text: "hola",
      },
      NOW,
    );
  return { chat, stores, replies, enqueue };
}

describe("composeAppChat", () => {
  it("atiende con la sesión de la app vigente", async () => {
    const s = setup();
    await s.enqueue("s-1");
    expect(await s.chat.processAppChat()).toBe(true);
    expect(s.replies).toEqual(["proposal"]);
    expect(s.stores.queue.tasks[0]?.status).toBe("done");
  });

  it("rechaza una sesión revocada, otra operadora inactiva u otro consultorio", async () => {
    for (const [over, session] of [
      [{}, "s-revocada"],
      [{ active: false }, "s-1"],
      [{ business: "biz-2" }, "s-1"],
    ] as const) {
      const s = setup(over);
      await s.enqueue(session);
      await s.chat.processAppChat();
      expect(s.replies).toEqual([]);
      expect(s.stores.queue.tasks[0]?.status).toBe("denied");
    }
  });

  it("sin operation responde el aviso fijo y recordWhatsApp guarda el turno", async () => {
    const s = setup();
    const chat = composeAppChat({
      stores: s.stores,
      events: memoryEventOutbox(),
      appSessions: { list: async () => [] },
      hasOperator: () => true,
      businessOf: () => "biz-1",
      now: () => NOW,
    });
    await s.enqueue();
    await chat.processAppChat();
    expect(s.stores.history.messages.at(-1)?.text).toContain(
      "no está activado",
    );
    const wrapped = chat.recordWhatsApp(async () => "listo");
    await wrapped(
      {
        id: "wa",
        operatorId: "op-1",
        command: "operacion",
        grantId: "g",
        operation: { kind: "proposal", text: "hola" },
      },
      async () => true,
    );
    expect(
      s.stores.history.messages.slice(-2).map((m) => [m.channel, m.text]),
    ).toEqual([
      ["whatsapp", "hola"],
      ["whatsapp", "listo"],
    ]);
  });
});
