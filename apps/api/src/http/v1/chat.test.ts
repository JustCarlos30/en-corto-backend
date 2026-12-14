import type { AddressInfo } from "node:net";
import {
  APP_ACCESS_MS,
  APP_REFRESH_MS,
  memoryAppChatQueue,
  memoryAppSessions,
  memoryChatHistory,
  memoryEventOutbox,
  type TemplateStore,
} from "@encorto/application";
import { afterEach, describe, expect, it } from "vitest";
import { createApi } from "../../index.js";
import { hashAppToken } from "./authenticate.js";
import { composeChat } from "./compose/chat.js";
import type { V1Dependencies } from "./types.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const ACCESS = "a".repeat(43);
const OTHER = "o".repeat(43);

const store: TemplateStore = {
  async insert() {},
  async get() {
    return null;
  },
  async claim() {
    return null;
  },
  async finish() {},
};

const servers: ReturnType<typeof createApi>[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

async function fixture(withChat = true) {
  const appSessions = memoryAppSessions();
  const sessionIds: Record<string, string> = {};
  for (const [token, operatorId] of [
    [ACCESS, "op-1"],
    [OTHER, "op-2"],
  ] as const)
    sessionIds[operatorId] = await appSessions.open({
      operatorId,
      phone: "5512345678",
      scope: "operator",
      accessHash: hashAppToken(token),
      refreshHash: hashAppToken(`${token}r`),
      now: NOW,
      accessExpiresAt: new Date(NOW.getTime() + APP_ACCESS_MS),
      refreshExpiresAt: new Date(NOW.getTime() + APP_REFRESH_MS),
    });
  const history = memoryChatHistory();
  const queue = memoryAppChatQueue();
  const events = memoryEventOutbox();
  const buckets: string[] = [];
  let wait = 0;
  const v1: V1Dependencies = {
    appSessions,
    operators: {
      async resolve(id) {
        return id === "op-1" || id === "op-2"
          ? { businessId: "biz-1", phone: "5512345678" }
          : null;
      },
    },
    limiter: async (bucket, key) => {
      buckets.push(`${bucket}:${key}`);
      return wait;
    },
    ...(withChat
      ? {
          chat: await composeChat({
            mongo: { openAppChat: async () => ({ history, queue }) },
            events,
          }),
        }
      : {}),
  };
  const server = createApi({
    store,
    mode: "preview",
    now: () => NOW.toISOString(),
    v1,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, init: RequestInit = {}, token = ACCESS) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
    });
  const post = (body: unknown, token = ACCESS) =>
    call(
      "/v1/chat/messages",
      { method: "POST", body: JSON.stringify(body) },
      token,
    );
  return {
    call,
    post,
    history,
    queue,
    events,
    buckets,
    sessionIds,
    setWait: (n: number) => {
      wait = n;
    },
  };
}

const errorCode = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

describe("/v1/chat/messages", () => {
  it("501 sin deps.v1.chat", async () => {
    const f = await fixture(false);
    expect((await f.call("/v1/chat/messages")).status).toBe(501);
  });

  it("POST guarda, encola con canal app y la sesión, y responde 202", async () => {
    const f = await fixture();
    const res = await f.post({ text: "¿Qué tengo hoy?", clientId: "c-1" });
    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      id: expect.any(String),
      role: "operadora",
      channel: "app",
      text: "¿Qué tengo hoy?",
      status: "queued",
      at: NOW.toISOString(),
    });
    expect(f.queue.tasks).toEqual([
      expect.objectContaining({
        businessId: "biz-1",
        operatorId: "op-1",
        sessionId: f.sessionIds["op-1"],
        historyId: body.id,
      }),
    ]);
    expect(f.events.events.map((e) => e.type)).toEqual(["chat.message"]);
    expect(f.buckets).toEqual(["chat:op-1"]);
    // Mismo clientId: mismo mensaje, sin otra tarea.
    const again = await f.post({ text: "¿Qué tengo hoy?", clientId: "c-1" });
    expect(again.status).toBe(202);
    expect(((await again.json()) as { id: string }).id).toBe(body.id);
    expect(f.queue.tasks).toHaveLength(1);
  });

  it("422 con texto vacío, largo, campos de más o clientId inválido; 400 sin JSON", async () => {
    const f = await fixture();
    for (const body of [
      {},
      { text: "" },
      { text: "   " },
      { text: "x".repeat(2001) },
      { text: 5 },
      { text: "hola", extra: true },
      { text: "hola", clientId: "" },
      { text: "hola", clientId: "c".repeat(65) },
      { text: "hola", clientId: 3 },
    ]) {
      const res = await f.post(body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(await errorCode(res)).toBe("unprocessable");
    }
    const bad = await f.call("/v1/chat/messages", {
      method: "POST",
      body: "no json",
    });
    expect(bad.status).toBe(400);
    expect(f.queue.tasks).toEqual([]);
  });

  it("429 con Retry-After al pasar el tope chat", async () => {
    const f = await fixture();
    f.setWait(12);
    const res = await f.post({ text: "hola" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("12");
    expect(f.history.messages).toEqual([]);
  });

  it("GET pagina el historial propio, más reciente primero", async () => {
    const f = await fixture();
    for (const text of ["uno", "dos", "tres"]) await f.post({ text });
    await f.post({ text: "de otra" }, OTHER);
    await f.history.append(
      {
        businessId: "biz-1",
        operatorId: "op-1",
        role: "asistente",
        channel: "whatsapp",
        text: "respuesta",
        planId: "p1",
        at: NOW.toISOString(),
      },
      NOW,
    );
    const res = await f.call("/v1/chat/messages?limit=2");
    expect(res.status).toBe(200);
    const page = (await res.json()) as {
      items: Record<string, unknown>[];
      nextCursor: string | null;
    };
    expect(page.items.map((m) => m.text)).toEqual(["respuesta", "tres"]);
    expect(page.items[0]).toEqual({
      id: expect.any(String),
      role: "asistente",
      channel: "whatsapp",
      text: "respuesta",
      planId: "p1",
      at: NOW.toISOString(),
    });
    expect(page.items[0]).not.toHaveProperty("businessId");
    const next = await f.call(
      `/v1/chat/messages?limit=2&cursor=${page.nextCursor}`,
    );
    const rest = (await next.json()) as {
      items: { text: string }[];
      nextCursor: string | null;
    };
    expect(rest.items.map((m) => m.text)).toEqual(["dos", "uno"]);
    expect(rest.nextCursor).toBeNull();
    expect((await f.call("/v1/chat/messages?cursor=zzz")).status).toBe(400);
    expect((await f.call("/v1/chat/messages?limit=0")).status).toBe(400);
  });
});
