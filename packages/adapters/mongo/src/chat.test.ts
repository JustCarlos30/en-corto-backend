import { randomUUID } from "node:crypto";
import {
  appChatTaskId,
  type ChatMessage,
  InvalidChatCursor,
} from "@encorto/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openAssistantStore } from "./assistant/store.js";
import { openBusinessAuthStore } from "./business-access/store.js";
import { CHAT_STORED_CHARS } from "./chat/history.js";
import { openAppChat } from "./chat/index.js";
import { openOperatorChatStore } from "./operator-chat/store.js";

const now = new Date(Math.ceil(Date.now() / 1_000) * 1_000);
const later = (ms: number) => new Date(now.getTime() + ms);
const msg = (
  text: string,
  over: Partial<Omit<ChatMessage, "id">> = {},
): Omit<ChatMessage, "id"> => ({
  businessId: "biz",
  operatorId: "op",
  role: "operadora",
  channel: "app",
  text,
  at: now.toISOString(),
  ...over,
});

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("app chat against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  const platform = { businessId: "platform", mode: "live" as const };
  beforeAll(async () => {
    client = new MongoClient(uri as string, {
      serverSelectionTimeoutMS: 2_000,
      retryWrites: false,
    });
    await client.connect();
    db = client.db(`app_chat_test_${randomUUID().replaceAll("-", "")}`);
  });
  beforeEach(async () => {
    for (const name of [
      "chat_messages",
      "operator_chat_commands",
      "assistant_plans",
    ])
      await db.collection(name).deleteMany({});
  });
  afterAll(async () => {
    if (db) await db.dropDatabase();
    await client?.close();
  });

  it("pagina por cursor, más reciente primero, aislado por consultorio, operadora y modo", async () => {
    const { history } = await openAppChat(db, platform);
    const preview = (await openAppChat(db, { ...platform, mode: "preview" }))
      .history;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push((await history.append(msg(`m${i}`), now)).id);
    await history.append(msg("otro consultorio", { businessId: "biz2" }), now);
    await history.append(msg("otra operadora", { operatorId: "op2" }), now);
    await preview.append(msg("preview"), now);
    const first = await history.page("biz", "op", { limit: 2 });
    expect(first.messages.map((m) => m.text)).toEqual(["m4", "m3"]);
    expect(first.next).toBe(ids[3]);
    const second = await history.page("biz", "op", {
      before: first.next as string,
      limit: 2,
    });
    expect(second.messages.map((m) => m.text)).toEqual(["m2", "m1"]);
    const last = await history.page("biz", "op", {
      before: second.next as string,
      limit: 2,
    });
    expect(last.messages.map((m) => m.text)).toEqual(["m0"]);
    expect(last.next).toBeNull();
    await expect(
      history.page("biz", "op", { before: "nope", limit: 2 }),
    ).rejects.toBeInstanceOf(InvalidChatCursor);
  });

  it("guarda quién del equipo firma el mensaje y solo en mensajes del asistente (D38)", async () => {
    const { history } = await openAppChat(db, platform);
    const saved = await history.append(
      msg("📅 La Agenda: ya está en tu calendario.", {
        role: "asistente",
        agent: "agenda",
      }),
      now,
    );
    expect(saved.agent).toBe("agenda");
    await history.append(msg("sin firma", { role: "asistente" }), now);
    const page = await history.page("biz", "op", { limit: 5 });
    expect(page.messages.map((m) => m.agent)).toEqual([undefined, "agenda"]);
    await expect(
      history.append(
        msg("de ella", { role: "operadora", agent: "agenda" }),
        now,
      ),
    ).rejects.toThrow("Invalid chat message");
    await expect(
      history.append(
        msg("rol inventado", { role: "asistente", agent: "jefe" as never }),
        now,
      ),
    ).rejects.toThrow("Invalid chat message");
  });

  it("appendOnce es idempotente por clientId y setStatus solo toca mensajes de la operadora en la app", async () => {
    const { history } = await openAppChat(db, platform);
    const a = await history.appendOnce(
      msg("hola", { status: "queued" }),
      "c1",
      now,
    );
    const b = await history.appendOnce(msg("hola otra vez"), "c1", now);
    expect(a.created).toBe(true);
    expect(b).toEqual({ message: a.message, created: false });
    // El mismo clientId de otra operadora es otro mensaje.
    expect(
      (await history.appendOnce(msg("x", { operatorId: "op2" }), "c1", now))
        .created,
    ).toBe(true);
    await history.setStatus("biz2", a.message.id, "done", now);
    await history.setStatus("biz", a.message.id, "done", now);
    const reply = await history.append(
      msg("respuesta", { role: "asistente" }),
      now,
    );
    await history.setStatus("biz", reply.id, "failed", now);
    const page = await history.page("biz", "op", { limit: 10 });
    expect(page.messages.map((m) => [m.text, m.status])).toEqual([
      ["respuesta", undefined],
      ["hola", "done"],
    ]);
    const doc = await db.collection("chat_messages").findOne({ text: "hola" });
    expect(doc?.purgeAt.getTime()).toBe(now.getTime() + 90 * 86_400_000);
    const long = await history.append(msg("x".repeat(9000)), now);
    expect(long.text).toHaveLength(CHAT_STORED_CHARS);
  });

  it("la cola de la app no la reclama el procesador de WhatsApp y viceversa", async () => {
    await openBusinessAuthStore(db, platform.businessId, platform.mode);
    const whatsapp = await openOperatorChatStore(
      db,
      platform.businessId,
      platform.mode,
    );
    const { queue } = await openAppChat(db, platform);
    expect(
      await queue.enqueue(
        {
          businessId: "biz",
          operatorId: "op",
          sessionId: "s1",
          historyId: "h1",
          text: "¿qué tengo hoy?",
        },
        now,
      ),
    ).toBe("queued");
    expect(
      await queue.enqueue(
        { businessId: "biz", operatorId: "op", historyId: "h1", text: "x" },
        now,
      ),
    ).toBe("duplicate");
    expect(await whatsapp.claim(later(1_000))).toBeNull();
    await whatsapp.enqueue(
      {
        operatorId: "op",
        messageKey: "wa-1",
        sentAt: now.toISOString(),
        command: "uso",
      },
      now,
    );
    const task = await queue.claim(later(1_000));
    expect(task).toEqual({
      id: appChatTaskId("h1"),
      businessId: "biz",
      operatorId: "op",
      sessionId: "s1",
      historyId: "h1",
      text: "¿qué tengo hoy?",
    });
    expect(await queue.claim(later(1_000))).toBeNull();
    expect((await whatsapp.claim(later(1_000)))?.id).toBe("wa-1");
    await queue.finish(appChatTaskId("h1"), "done", later(2_000));
    const doc = await db
      .collection("operator_chat_commands")
      .findOne({ messageKey: appChatTaskId("h1") });
    expect(doc).toMatchObject({
      status: "done",
      channel: "app",
      grantId: null,
      businessId: "platform",
      tenantId: "biz",
    });
    // Otro ámbito de plataforma no ve la tarea.
    const other = await openAppChat(db, { ...platform, businessId: "p2" });
    await queue.enqueue(
      { businessId: "biz", operatorId: "op", historyId: "h2", text: "y" },
      now,
    );
    expect(await other.queue.claim(later(1_000))).toBeNull();
  });

  it("planInfo lee el plan guardado por el asistente del consultorio", async () => {
    const assistant = await openAssistantStore(db, {
      businessId: "biz",
      mode: "live",
    });
    const expiresAt = later(600_000).toISOString();
    await assistant.savePlan({
      id: "plan1",
      operatorId: "op",
      createdAt: now.toISOString(),
      expiresAt,
      steps: [
        { n: 1, kind: "remember", subject: "Ana", fact: "x", summary: "s" },
        { n: 2, kind: "remember", subject: "Ana", fact: "y", summary: "s" },
      ],
    });
    const { planInfo } = await openAppChat(db, platform);
    expect(await planInfo("biz", "op", "plan1")).toEqual({
      steps: 2,
      expiresAt,
    });
    expect(await planInfo("biz", "op2", "plan1")).toBeNull();
    expect(await planInfo("biz2", "op", "plan1")).toBeNull();
    expect(await planInfo("biz", "op", "nope")).toBeNull();
  });
});
