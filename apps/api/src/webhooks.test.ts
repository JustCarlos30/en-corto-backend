import type { AddressInfo } from "node:net";
import type {
  IncomingTestReply,
  TemplateStore,
  TestReplyStore,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ApiDependencies,
  createApi,
  type TestReplyReceiver,
} from "./index.js";

const servers: ReturnType<typeof createApi>[] = [];
const receivedAt = "2026-12-07T12:00:00.000Z";
const incoming: IncomingTestReply = {
  scope: "configured-scope",
  deliveryKey: "delivery-hash",
  messageKey: "message-hash",
  answer: " Confirmo ",
  sentAt: "2026-12-07T11:59:00.000Z",
};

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

function dependencies(): ApiDependencies & {
  receiver: TestReplyReceiver;
  replyStore: TestReplyStore;
} {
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
  return {
    store,
    mode: "preview",
    token: "test-token",
    now: () => receivedAt,
    receiver: {
      scope: incoming.scope,
      decode: vi.fn(() => ({ kind: "reply" as const, reply: incoming })),
    },
    replyStore: {
      record: vi.fn(async () => "recorded" as const),
      latest: vi.fn(async () => null),
    },
  };
}

async function fixture(deps: ApiDependencies = dependencies()) {
  const server = createApi(deps);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    post: (
      raw = "{}",
      headers: Record<string, string> = {},
      path = "/webhooks/kapso",
    ) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: raw,
      }),
    get: (authorization?: string, path = "/test-chat/replies/latest") =>
      fetch(`${base}${path}`, {
        headers: authorization ? { authorization } : {},
      }),
  };
}

describe("test chat HTTP API", () => {
  it("returns 404 on both routes when the receiver is disabled", async () => {
    const { receiver: _receiver, ...deps } = dependencies();
    const api = await fixture(deps);
    expect((await api.post()).status).toBe(404);
    expect((await api.get("Bearer test-token")).status).toBe(404);
    expect(deps.replyStore.record).not.toHaveBeenCalled();
    expect(deps.replyStore.latest).not.toHaveBeenCalled();
  });

  it("requires storage and a configured token even in preview", () => {
    const { token: _token, ...withoutToken } = dependencies();
    expect(() => createApi(withoutToken)).toThrow();
    const { replyStore: _store, ...withoutStore } = dependencies();
    expect(() => createApi(withoutStore)).toThrow();
  });

  it("passes exact JSON bytes and webhook headers to the verifier before recording", async () => {
    const deps = dependencies();
    const api = await fixture(deps);
    const raw = ' { "answer" : "Sí, confirmo", "n":1.00 }\r\n';
    const response = await api.post(raw, {
      "x-webhook-signature": "fake-signature",
      "x-webhook-event": "fake-event",
      "x-idempotency-key": "fake-delivery",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "recorded" });
    expect(deps.receiver.decode).toHaveBeenCalledWith(
      Buffer.from(raw),
      expect.objectContaining({
        "x-webhook-signature": "fake-signature",
        "x-webhook-event": "fake-event",
        "x-idempotency-key": "fake-delivery",
      }),
    );
    expect(deps.replyStore.record).toHaveBeenCalledWith({
      scope: incoming.scope,
      deliveryKey: incoming.deliveryKey,
      messageKey: incoming.messageKey,
      choice: "confirmo",
      sentAt: incoming.sentAt,
      receivedAt,
    });
  });

  it.each([400, 401] as const)(
    "honors verifier rejection %i without persisting or leaking the body",
    async (status) => {
      const deps = dependencies();
      deps.receiver.decode = vi.fn(() => ({
        kind: "invalid" as const,
        status,
      }));
      const api = await fixture(deps);
      const response = await api.post("malformed private payload");
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: "Request rejected" });
      expect(deps.replyStore.record).not.toHaveBeenCalled();
    },
  );

  it("acknowledges ignored events without writing", async () => {
    const deps = dependencies();
    deps.receiver.decode = vi.fn(() => ({ kind: "ignored" as const }));
    const api = await fixture(deps);
    const response = await api.post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ignored" });
    expect(deps.replyStore.record).not.toHaveBeenCalled();
  });

  it("acknowledges duplicates returned by storage", async () => {
    const deps = dependencies();
    deps.replyStore.record = vi.fn(async () => "duplicate" as const);
    const api = await fixture(deps);
    const response = await api.post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "duplicate" });
  });

  it("waits for persistence before acknowledging delivery", async () => {
    const deps = dependencies();
    let finish!: (status: "recorded") => void;
    let entered!: () => void;
    const writing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    deps.replyStore.record = () => {
      entered();
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const api = await fixture(deps);
    let acknowledged = false;
    const response = api.post().then((result) => {
      acknowledged = true;
      return result;
    });
    await writing;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(acknowledged).toBe(false);
    finish("recorded");
    expect((await response).status).toBe(200);
  });

  it("returns a sanitized 503 on persistence failure", async () => {
    const deps = dependencies();
    deps.replyStore.record = vi.fn(async () => {
      throw new Error("private phone, message and database URI");
    });
    const api = await fixture(deps);
    const response = await api.post();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Service unavailable" });
  });

  it("allows exactly 64 KiB, limits bytes rather than characters, and preserves the template limit", async () => {
    const deps = dependencies();
    deps.receiver.decode = vi.fn(() => ({ kind: "ignored" as const }));
    const api = await fixture(deps);
    const atLimit = JSON.stringify("x".repeat(64 * 1024 - 2));
    expect((await api.post(atLimit)).status).toBe(200);
    expect(deps.receiver.decode).toHaveBeenCalledTimes(1);
    expect((await api.post(`${atLimit} `)).status).toBe(413);
    expect((await api.post(JSON.stringify("é".repeat(33 * 1024)))).status).toBe(
      413,
    );
    expect(deps.receiver.decode).toHaveBeenCalledTimes(1);
    expect(
      (
        await api.post(
          JSON.stringify({ padding: "x".repeat(2048) }),
          {},
          "/template-tests",
        )
      ).status,
    ).toBe(413);
  });

  it("requires a JSON content type without calling the verifier", async () => {
    const deps = dependencies();
    const api = await fixture(deps);
    expect(
      (await api.post("{}", { "content-type": "text/plain" })).status,
    ).toBe(415);
    expect(deps.receiver.decode).not.toHaveBeenCalled();
    expect(
      (
        await api.post("{}", {
          "content-type": "application/json; charset=utf-8",
        })
      ).status,
    ).toBe(200);
  });

  it.each(["preview"] as const)(
    "requires the exact configured Bearer to read latest in %s",
    async (mode) => {
      const deps = { ...dependencies(), mode };
      const api = await fixture(deps);
      for (const token of [
        undefined,
        "Bearer wrong",
        "Basic test-token",
        "Bearer test-token-extra",
      ]) {
        expect((await api.get(token)).status).toBe(401);
      }
      expect(deps.replyStore.latest).not.toHaveBeenCalled();
      const response = await api.get("Bearer test-token");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ reply: null });
      expect(deps.replyStore.latest).toHaveBeenCalledWith(incoming.scope);
    },
  );

  it("returns only the public summary for the configured scope", async () => {
    const deps = dependencies();
    deps.replyStore.latest = vi.fn(async () => ({
      choice: "reprogramar" as const,
      sentAt: incoming.sentAt,
      receivedAt,
      scope: "private",
      messageKey: "private",
      recipient: "private",
      answer: "private",
    }));
    const api = await fixture(deps);
    const response = await api.get(
      "Bearer test-token",
      "/test-chat/replies/latest?scope=untrusted",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      reply: { choice: "reprogramar", sentAt: incoming.sentAt, receivedAt },
    });
    expect(deps.replyStore.latest).toHaveBeenCalledWith(incoming.scope);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("sanitizes latest-read errors", async () => {
    const deps = dependencies();
    deps.replyStore.latest = vi.fn(async () => {
      throw new Error("private stored content");
    });
    const api = await fixture(deps);
    const response = await api.get("Bearer test-token");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Service unavailable" });
  });
});
