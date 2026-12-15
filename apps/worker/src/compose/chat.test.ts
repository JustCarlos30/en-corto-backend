import {
  type Account,
  type AccountStore,
  type AppSession,
  createOperatorRegistry,
  memoryAppChatQueue,
  memoryChatHistory,
  memoryEventOutbox,
} from "@encorto/application";
import { describe, expect, it } from "vitest";
import { composeAppChat, registryAccess } from "./chat.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");

function setup(
  over: {
    business?: string;
    active?: boolean;
    access?: Pick<
      Parameters<typeof composeAppChat>[0],
      "hasOperator" | "businessOf"
    >;
  } = {},
) {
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
  const lines: string[] = [];
  const chat = composeAppChat({
    stores,
    events,
    appSessions: { list: async (id) => (id === "op-1" ? sessions : []) },
    hasOperator: (id) => (over.active ?? true) && id === "op-1",
    businessOf: () => over.business ?? "biz-1",
    ...over.access,
    operation: async (task) => {
      replies.push(task.operation?.kind ?? "");
      return "respuesta";
    },
    now: () => NOW,
    log: (line) => lines.push(line),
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
  return { chat, stores, replies, enqueue, lines };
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
    for (const [over, session, reason] of [
      [{}, "s-revocada", "session"],
      [{ active: false }, "s-1", "operator"],
      [{ business: "biz-2" }, "s-1", "business"],
    ] as const) {
      const s = setup(over);
      await s.enqueue(session);
      await s.chat.processAppChat();
      expect(s.replies).toEqual([]);
      expect(s.stores.queue.tasks[0]?.status).toBe("denied");
      expect(s.lines).toEqual([
        `App chat message failed: reason=denied_${reason}`,
      ]);
    }
  });

  it("atiende a una cuenta recién activada que el registro aún no tenía (alta en el api)", async () => {
    const account: Account = {
      operatorId: "op-1",
      phone: "",
      status: "activa",
      businessId: "biz-1",
      createdAt: NOW.toISOString(),
    };
    let stored: Account | null = null;
    const accounts = {
      active: async () => (stored ? [stored] : []),
      get: async (id: string) => (id === "op-1" ? stored : null),
    } as unknown as AccountStore;
    const registry = createOperatorRegistry(new Map(), accounts);
    await registry.refresh();
    // El api confirma el alta después del último refresco del worker.
    stored = account;
    const s = setup({ access: registryAccess(registry, "plataforma") });
    await s.enqueue("s-1");
    await s.chat.processAppChat();
    expect(s.lines).toEqual([]);
    expect(s.replies).toEqual(["proposal"]);
    expect(s.stores.queue.tasks[0]?.status).toBe("done");
    // Una cuenta que no está activa sigue sin atenderse.
    stored = { ...account, operatorId: "op-1", status: "prospecto" };
    const other = setup({
      access: registryAccess(
        createOperatorRegistry(new Map(), accounts),
        "plataforma",
      ),
    });
    await other.enqueue("s-1");
    await other.chat.processAppChat();
    expect(other.replies).toEqual([]);
    expect(other.lines).toEqual([
      "App chat message failed: reason=denied_operator",
    ]);
  });

  it("sin operation responde el aviso fijo", async () => {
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
  });
});
