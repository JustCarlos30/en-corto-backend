import type { AddressInfo } from "node:net";
import {
  APP_ACCESS_MS,
  APP_REFRESH_MS,
  type EventOutbox,
  memoryAppSessions,
  memoryEventOutbox,
  type TemplateStore,
} from "@encorto/application";
import { afterEach, describe, expect, it } from "vitest";
import { createApi } from "../../index.js";
import { hashAppToken } from "./authenticate.js";
import { createEventsComposition } from "./compose/events.js";
import type { EventsDeps } from "./routes/events.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const ACCESS = "a".repeat(43);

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
const aborts: AbortController[] = [];
afterEach(async () => {
  for (const a of aborts.splice(0)) a.abort();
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

async function fixture(events?: Partial<EventsDeps>, outbox?: EventOutbox) {
  const appSessions = memoryAppSessions();
  await appSessions.open({
    operatorId: "op-1",
    phone: "5512345678",
    scope: "operator",
    accessHash: hashAppToken(ACCESS),
    refreshHash: hashAppToken(`${ACCESS}r`),
    now: NOW,
    accessExpiresAt: new Date(NOW.getTime() + APP_ACCESS_MS),
    refreshExpiresAt: new Date(NOW.getTime() + APP_REFRESH_MS),
  });
  const box = outbox ?? memoryEventOutbox();
  const composition = createEventsComposition({
    outbox: box,
    pollMs: 10,
    now: () => NOW,
  });
  const abort = new AbortController();
  aborts.push(abort);
  composition.start(abort.signal);
  const server = createApi({
    store,
    mode: "preview",
    now: () => NOW.toISOString(),
    v1: {
      appSessions,
      operators: {
        async resolve(id) {
          return id === "op-1"
            ? { businessId: "biz-1", phone: "5512345678" }
            : null;
        },
      },
      events: { ...composition.deps, ...events },
    },
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { box, base };
}

/** Lee el flujo hasta que `done(texto)` o se agote el tiempo. */
async function readUntil(
  res: Response,
  done: (text: string) => boolean,
  ms = 2_000,
): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("sin cuerpo");
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + ms;
  while (!done(text) && Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((r) =>
        setTimeout(() => r({ done: true, value: undefined }), 100),
      ),
    ]);
    if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
    else if (chunk.done && done(text)) break;
  }
  await reader.cancel().catch(() => {});
  return text;
}

const auth = { authorization: `Bearer ${ACCESS}` };

describe("GET /v1/events", () => {
  it("sin sesión → 401 (el bearer solo cuenta en la cabecera)", async () => {
    const { base } = await fixture();
    expect((await fetch(`${base}/v1/events`)).status).toBe(401);
    expect(
      (await fetch(`${base}/v1/events?access_token=${ACCESS}`)).status,
    ).toBe(401);
  });

  it("transmite solo los eventos de su consultorio, sin datos de más", async () => {
    const { base, box } = await fixture();
    const res = await fetch(`${base}/v1/events`, { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await box.publish(
      {
        businessId: "otro",
        type: "chat.message",
        data: { messageId: "x", role: "asistente" },
      },
      NOW,
    );
    await box.publish(
      {
        businessId: "biz-1",
        operatorId: "op-1",
        type: "payment.verified",
        data: {
          chargeId: "c1",
          amountMinor: 65_000,
          alias: "Ana",
          verifiedAt: NOW.toISOString(),
        },
      },
      NOW,
    );
    const text = await readUntil(res, (t) => t.includes("payment.verified"));
    expect(text).toContain("retry: 3000");
    expect(text).toContain("id: 000000000002\nevent: payment.verified\ndata: ");
    expect(text).not.toContain("messageId");
    const data = JSON.parse(
      text
        .split("\n")
        .find((l) => l.startsWith("data: {"))
        ?.slice(6) ?? "{}",
    );
    expect(data).toEqual({
      id: "000000000002",
      type: "payment.verified",
      at: NOW.toISOString(),
      data: {
        chargeId: "c1",
        amountMinor: 65_000,
        alias: "Ana",
        verifiedAt: NOW.toISOString(),
      },
    });
  });

  it("reanuda con Last-Event-ID", async () => {
    const box = memoryEventOutbox();
    for (const id of ["m1", "m2", "m3"])
      await box.publish(
        {
          businessId: "biz-1",
          type: "chat.message",
          data: { messageId: id, role: "asistente" },
        },
        NOW,
      );
    const { base } = await fixture({}, box);
    const res = await fetch(`${base}/v1/events`, {
      headers: { ...auth, "last-event-id": "000000000001" },
    });
    const text = await readUntil(res, (t) => t.includes("m3"));
    expect(text).not.toContain("m1");
    expect(text.indexOf("m2")).toBeLessThan(text.indexOf("m3"));
  });

  it("cursor vencido → event: reset", async () => {
    const box = memoryEventOutbox();
    const { base } = await fixture(
      {},
      { ...box, since: async () => ({ events: [], cursor: "", reset: true }) },
    );
    const res = await fetch(`${base}/v1/events`, {
      headers: { ...auth, "last-event-id": "000000000001" },
    });
    expect(await readUntil(res, (t) => t.includes("event: reset"))).toContain(
      "event: reset\ndata: {}",
    );
  });

  it("manda : ping y corta al llegar al máximo", async () => {
    const { base } = await fixture({ pingMs: 20, maxMs: 120 });
    const res = await fetch(`${base}/v1/events`, { headers: auth });
    // res.text() termina solo porque el servidor corta la conexión.
    const text = await res.text();
    expect(text).toContain(": ping\n\n");
  });
});
