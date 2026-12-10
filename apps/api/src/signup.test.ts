import type { AddressInfo } from "node:net";
import {
  type Account,
  type AccountStore,
  type BusinessAuthStore,
  type OperatorMessage,
  createOperatorRegistry,
  hashSignupToken,
} from "@yacayo/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BusinessApiAccess } from "./business-access.js";
import { createApi } from "./index.js";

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

const at = "2026-12-10T12:00:00.000Z";
const token = Buffer.alloc(32, 9).toString("base64url");
const form = {
  token,
  nombre: "Ana",
  consultorio: "Nutri Ana",
  especialidad: "",
  precio: 650,
  anticipo: 200,
  clabe: "002010077777777771",
  titular: "Ana López",
};
const active: Account = {
  operatorId: "nueva",
  phone: "5215512345678",
  status: "activa",
  businessId: "c0123456789abcdef0123",
  createdAt: at,
};

async function fixture(message: OperatorMessage | null = null) {
  const accounts = {
    touch: vi.fn(async () => "ok" as "ok" | "limit"),
    get: vi.fn(async () => null),
    active: vi.fn(async () => []),
    saveLead: vi.fn(async () => {}),
    startSignup: vi.fn(async () => {}),
    completeSignup: vi.fn(async (via: unknown) =>
      via === hashSignupToken(token) ? active : ("expired" as const),
    ),
    setChannel: vi.fn(async () => {}),
    setBank: vi.fn(async () => {}),
    pendingBanks: vi.fn(async () => []),
  } satisfies AccountStore;
  const registry = createOperatorRegistry(new Map([["fija", "524761509858"]]));
  const auth = {
    queueLogin: vi.fn(async () => "queued" as const),
    openSignupSession: vi.fn(async () => true),
  } as unknown as BusinessAuthStore;
  const chat = {
    enqueue: vi.fn(async (_task: unknown, _at: Date) => "queued" as const),
    claim: vi.fn(async () => null),
    authorized: vi.fn(async () => false),
    signOut: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
  };
  const business: BusinessApiAccess = {
    businessId: "plataforma",
    origin: "https://encorto.test",
    store: auth,
    reserveExchange: vi.fn(async () => 0),
    hasOperator: (id) => registry.has(id),
    hasWebOperator: (id) => id === "fija",
    decodeOperator: vi.fn(() => message),
    validDelivery: () => true,
    chat,
    chatPhone: "+56920403095",
    accounts: { store: accounts, registry },
  };
  const server = createApi({ store: {} as never, business, mode: "live" });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, type = "application/json") =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": type },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { accounts, registry, auth, chat, post };
}

const prospect = (over: Partial<OperatorMessage> = {}): OperatorMessage => ({
  operatorId: "desconocido",
  phone: "5215599998888",
  messageKey: "k1",
  sentAt: at,
  command: "operacion",
  operation: { kind: "proposal", text: "Hola" },
  ...over,
});

describe("alta sola (ADR 0017)", () => {
  it("un número desconocido entra a la cola como prospecto, sin su teléfono", async () => {
    const api = await fixture(prospect());
    const response = await api.post("/webhooks/kapso", "{}");
    expect(await response.json()).toEqual({ status: "queued" });
    expect(api.accounts.touch).toHaveBeenCalledWith(
      "desconocido",
      "5215599998888",
      expect.any(Date),
    );
    const [task] = api.chat.enqueue.mock.calls[0] ?? [];
    expect(task).not.toHaveProperty("phone");
    expect(task).toMatchObject({ operatorId: "desconocido" });
  });

  it("pasado el tope diario no encola nada", async () => {
    const api = await fixture(prospect());
    api.accounts.touch.mockResolvedValueOnce("limit");
    const response = await api.post("/webhooks/kapso", "{}");
    expect(await response.json()).toEqual({ status: "limited" });
    expect(api.chat.enqueue).not.toHaveBeenCalled();
  });

  it("«Entrar» de un prospecto no pide enlace web: lo atiende el prospecto", async () => {
    const api = await fixture(
      prospect({ command: "entrar", operation: undefined } as never),
    );
    await api.post("/webhooks/kapso", "{}");
    expect(api.auth.queueLogin).not.toHaveBeenCalled();
    expect(api.chat.enqueue.mock.calls[0]?.[0]).toMatchObject({
      command: "operacion",
      operation: { kind: "proposal", text: "Entrar" },
    });
  });

  it("el alta activa la cuenta, abre la sesión del chat y devuelve el bot", async () => {
    const api = await fixture();
    const response = await api.post("/alta/cuenta", form);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      bot: "+56920403095",
      clabe: "pendiente",
    });
    expect(api.registry.has("nueva")).toBe(true);
    expect(api.auth.openSignupSession).toHaveBeenCalledWith(
      "nueva",
      expect.stringMatching(/^[0-9a-f]{64}$/),
      expect.any(Date),
      expect.any(Date),
    );
  });

  it("errores del formulario en palabras de la usuaria; enlace vencido es 410", async () => {
    const api = await fixture();
    const bad = await api.post("/alta/cuenta", { ...form, clabe: "1" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Revisa tu CLABE." });
    const used = await api.post("/alta/cuenta", {
      ...form,
      token: "b".repeat(43),
    });
    expect(used.status).toBe(410);
    expect(api.auth.openSignupSession).not.toHaveBeenCalled();
    expect((await api.post("/alta/cuenta", form, "text/plain")).status).toBe(
      415,
    );
  });

  it("una cuenta nueva que escribe «Entrar» abre su sesión del chat, no un enlace web", async () => {
    const api = await fixture({
      operatorId: "nueva",
      messageKey: "k2",
      sentAt: at,
      command: "entrar",
    });
    api.registry.add(active);
    await api.post("/webhooks/kapso", "{}");
    expect(api.auth.queueLogin).not.toHaveBeenCalled();
    expect(api.auth.openSignupSession).toHaveBeenCalled();
    expect(api.chat.enqueue.mock.calls[0]?.[0]).toMatchObject({
      command: "ayuda",
    });
  });
});
