import { describe, expect, it } from "vitest";
import {
  type ChatTask,
  chatMessageWire,
  memoryAppChatQueue,
  memoryChatHistory,
  memoryEventOutbox,
  planIdFor,
  processNextAppChatMessage,
  sendAppChatMessage,
} from "./index.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const caller = { businessId: "biz-1", operatorId: "op-1", sessionId: "s-1" };

function setup() {
  const history = memoryChatHistory();
  const queue = memoryAppChatQueue();
  const events = memoryEventOutbox();
  return { history, queue, events };
}

describe("sendAppChatMessage", () => {
  it("guarda en cola, encola una vez por clientId y avisa", async () => {
    const d = setup();
    const first = await sendAppChatMessage({
      ...d,
      caller,
      text: "¿Qué tengo hoy?",
      clientId: "c-1",
      now: NOW,
    });
    expect(first).toMatchObject({
      role: "operadora",
      channel: "app",
      status: "queued",
      text: "¿Qué tengo hoy?",
    });
    const again = await sendAppChatMessage({
      ...d,
      caller,
      text: "¿Qué tengo hoy?",
      clientId: "c-1",
      now: NOW,
    });
    expect(again.id).toBe(first.id);
    expect(d.history.messages).toHaveLength(1);
    expect(d.queue.tasks).toEqual([
      {
        id: `app:${first.id}`,
        businessId: "biz-1",
        operatorId: "op-1",
        sessionId: "s-1",
        historyId: first.id,
        text: "¿Qué tengo hoy?",
        status: "queued",
      },
    ]);
    expect(d.events.events.map((e) => e.type)).toEqual(["chat.message"]);
  });

  it("marca failed si no se pudo encolar", async () => {
    const d = setup();
    d.queue.enqueue = async () => {
      throw new Error("mongo");
    };
    await expect(
      sendAppChatMessage({ ...d, caller, text: "hola", now: NOW }),
    ).rejects.toThrow();
    expect(d.history.messages[0]?.status).toBe("failed");
    expect(d.events.events).toEqual([]);
  });
});

describe("processNextAppChatMessage", () => {
  const enqueue = async (d: ReturnType<typeof setup>) =>
    sendAppChatMessage({ ...d, caller, text: "Cóbrale 500 a Ana", now: NOW });

  it("corre el asistente con la sesión como contexto y guarda la respuesta con su plan", async () => {
    const d = setup();
    const sent = await enqueue(d);
    const seen: ChatTask[] = [];
    const done = await processNextAppChatMessage({
      ...d,
      authorized: async () => true,
      operation: async (task, allowed) => {
        seen.push(task);
        expect(await allowed()).toBe(true);
        return "1️⃣ Cobro a Ana\n\n👉 ¿Lo hago?";
      },
      planInfo: async (businessId, operatorId, planId) =>
        businessId === "biz-1" &&
        operatorId === "op-1" &&
        planId === planIdFor(`app:${sent.id}`)
          ? { steps: 1, expiresAt: "2026-12-14T18:10:00.000Z" }
          : null,
      now: () => NOW,
    });
    expect(done).toBe(true);
    expect(seen[0]).toEqual({
      id: `app:${sent.id}`,
      operatorId: "op-1",
      command: "operacion",
      grantId: "app:s-1",
      operation: { kind: "proposal", text: "Cóbrale 500 a Ana" },
    });
    const [asked, answered] = d.history.messages;
    expect(asked?.status).toBe("done");
    expect(answered).toMatchObject({
      role: "asistente",
      channel: "app",
      planId: planIdFor(`app:${sent.id}`),
    });
    expect(d.events.events.map((e) => [e.type, e.data])).toEqual([
      ["chat.message", { messageId: asked?.id, role: "operadora" }],
      ["chat.message", { messageId: answered?.id, role: "asistente" }],
      [
        "plan.created",
        {
          planId: planIdFor(`app:${sent.id}`),
          steps: 1,
          expiresAt: "2026-12-14T18:10:00.000Z",
        },
      ],
    ]);
    expect(d.queue.tasks[0]?.status).toBe("done");
    expect(
      await processNextAppChatMessage({
        ...d,
        authorized: async () => true,
        operation: async () => "x",
        now: () => NOW,
      }),
    ).toBe(false);
  });

  it("sin sesión vigente no corre el asistente", async () => {
    const d = setup();
    await enqueue(d);
    let ran = false;
    await processNextAppChatMessage({
      ...d,
      authorized: async () => false,
      operation: async () => {
        ran = true;
        return "x";
      },
      now: () => NOW,
    });
    expect(ran).toBe(false);
    expect(d.history.messages.map((m) => m.status)).toEqual(["failed"]);
    expect(d.queue.tasks[0]?.status).toBe("denied");
  });

  it("si la sesión se cerró mientras pensaba, no guarda la respuesta", async () => {
    const d = setup();
    await enqueue(d);
    let open = true;
    await processNextAppChatMessage({
      ...d,
      authorized: async () => open,
      operation: async () => {
        open = false;
        return "datos del consultorio";
      },
      now: () => NOW,
    });
    expect(d.history.messages).toHaveLength(1);
    expect(d.history.messages[0]?.status).toBe("failed");
    expect(d.queue.tasks[0]?.status).toBe("denied");
  });

  it("un fallo deja la tarea en unknown y no la reintenta", async () => {
    const d = setup();
    await enqueue(d);
    await expect(
      processNextAppChatMessage({
        ...d,
        authorized: async () => true,
        operation: async () => {
          throw new Error("llm");
        },
        now: () => NOW,
      }),
    ).rejects.toThrow();
    expect(d.queue.tasks[0]?.status).toBe("unknown");
    expect(d.history.messages[0]?.status).toBe("failed");
  });

  it("cada mensaje fallido deja una línea con su motivo y nunca el texto", async () => {
    for (const [result, reason] of [
      ["operator", "denied_operator"],
      ["business", "denied_business"],
      ["session", "denied_session"],
      [false, "denied_unknown"],
    ] as const) {
      const d = setup();
      await enqueue(d);
      const lines: string[] = [];
      await processNextAppChatMessage({
        ...d,
        authorized: async () => result,
        operation: async () => "x",
        now: () => NOW,
        log: (line) => lines.push(line),
      });
      expect(lines).toEqual([`App chat message failed: reason=${reason}`]);
      expect(d.history.messages[0]?.status).toBe("failed");
    }
  });

  it("un error deja una línea con su clase y el permiso de Mongo que falta, sin datos", async () => {
    const d = setup();
    await enqueue(d);
    const lines: string[] = [];
    const denied = Object.assign(
      new Error(
        'not authorized on yacayo to execute command { find: "business_soul", filter: { phone: "5512345678" } }',
      ),
      { name: "MongoServerError", code: 13, codeName: "Unauthorized" },
    );
    await expect(
      processNextAppChatMessage({
        ...d,
        authorized: async () => true,
        operation: async () => {
          throw denied;
        },
        now: () => NOW,
        log: (line) => lines.push(line),
      }),
    ).rejects.toThrow();
    expect(lines).toEqual([
      "App chat message failed: reason=error error=MongoServerError code=13 codeName=Unauthorized action=find collection=business_soul",
    ]);
    expect(lines.join()).not.toMatch(/5512345678|Ana|op-1|biz-1/);
  });

  it("sin sesión de la app (cookie del panel) no hay contexto del modelo", async () => {
    const d = setup();
    await sendAppChatMessage({
      ...d,
      caller: { businessId: "biz-1", operatorId: "op-1" },
      text: "hola",
      now: NOW,
    });
    let grant: string | null = "x";
    await processNextAppChatMessage({
      ...d,
      authorized: async () => true,
      operation: async (task) => {
        grant = task.grantId;
        return "hola";
      },
      now: () => NOW,
    });
    expect(grant).toBeNull();
  });
});

describe("chatMessageWire", () => {
  const base = {
    id: "m1",
    businessId: "biz-1",
    operatorId: "op-1",
    role: "asistente" as const,
    channel: "app" as const,
    text: "📅 La Agenda: ya está en tu calendario.",
    at: NOW.toISOString(),
  };

  it("incluye quién del equipo firma el mensaje, si lo trae (D38)", () => {
    expect(chatMessageWire({ ...base, agent: "agenda" })).toEqual({
      id: "m1",
      role: "asistente",
      channel: "app",
      text: base.text,
      agent: "agenda",
      at: base.at,
    });
    expect(chatMessageWire(base)).not.toHaveProperty("agent");
  });
});
