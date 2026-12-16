import type { Charge } from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import {
  createPeyBankRegistrar,
  createPeyGateway,
  OWN_ACCOUNT_PENDING,
} from "./index.js";

const PEY_ID = "01JBAVWE4NS5TGXHWGMX3KH23Q";
const PLATFORM = "01BBBBBBBBBBBBBBBBBBBBBBBB";
const input = {
  clabe: "002010077777777771",
  holder: "Ana López",
  alias: "Nutri Ana",
  entity: "PERSON" as const,
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

function registrar(response: () => Promise<Response>) {
  const transport = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) => response(),
  );
  return {
    transport,
    pey: createPeyBankRegistrar({
      apiKey: "sk_test",
      transport: transport as unknown as typeof fetch,
    }),
  };
}

describe("pey POST /bank-account", () => {
  it("manda la petición documentada y lee id + codiStatus", async () => {
    const { pey, transport } = registrar(async () =>
      json(200, { id: PEY_ID, codiStatus: "PENDING" }),
    );
    expect(await pey.register(input)).toEqual({
      status: "registered",
      peyId: PEY_ID,
      codiStatus: "PENDING",
    });
    const [url, init] = transport.mock.calls[0] ?? [];
    expect(url).toBe("https://api.pey.mx/bank-account");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(
      (init?.headers as Record<string, string> | undefined)?.authorization,
    ).toBe("Bearer sk_test");
    expect(JSON.parse(String(init?.body))).toEqual({
      alias: "Nutri Ana",
      name: "Ana López",
      clabe: "002010077777777771",
      entity: "PERSON",
    });
  });

  it("400 es rechazo con el tipo de error, sin el mensaje libre", async () => {
    const { pey } = registrar(async () =>
      json(400, {
        error: { type: "INVALID_CLABE", message: "clabe 002010077777777771" },
      }),
    );
    expect(await pey.register(input)).toEqual({
      status: "rejected",
      reason: "INVALID_CLABE",
    });
  });

  it("429 y 503 se pueden reintentar; 500, timeout y basura son inciertos", async () => {
    const limit = registrar(async () =>
      json(429, { error: { type: "CALL_LIMIT_REACHED" } }),
    );
    expect(await limit.pey.register(input)).toEqual({
      status: "retry",
      reason: "CALL_LIMIT_REACHED",
    });
    const down = registrar(async () => new Response("", { status: 503 }));
    expect(await down.pey.register(input)).toEqual({
      status: "retry",
      reason: "HTTP_503",
    });
    for (const response of [
      async () => json(500, { error: { type: "INTERNAL_SERVER_ERROR" } }),
      async () => {
        throw new DOMException("timeout", "TimeoutError");
      },
      async () => json(200, { id: "x", codiStatus: "PENDING" }),
      async () => json(200, { id: PEY_ID, codiStatus: "RARO" }),
    ]) {
      expect(await registrar(response).pey.register(input)).toEqual({
        status: "unknown",
      });
    }
  });

  it("no manda una CLABE mal formada", async () => {
    const { pey, transport } = registrar(async () => json(200, {}));
    expect(await pey.register({ ...input, clabe: "123" })).toMatchObject({
      status: "rejected",
    });
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("pey GET /bank-account/{id}", () => {
  it("lee el estado CoDi y nunca guarda errorMessage", async () => {
    const { pey, transport } = registrar(async () =>
      json(200, { id: PEY_ID, codiStatus: "ERROR", errorMessage: "Ana López" }),
    );
    expect(await pey.lookup(PEY_ID)).toEqual({
      status: "found",
      codiStatus: "ERROR",
      reason: "CODI_ERROR",
    });
    expect(transport.mock.calls[0]?.[0]).toBe(
      `https://api.pey.mx/bank-account/${PEY_ID}`,
    );
    expect(transport.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("404 es no encontrada; otros errores se reintentan", async () => {
    expect(
      await registrar(async () => json(404, {})).pey.lookup(PEY_ID),
    ).toEqual({ status: "not_found" });
    expect(
      await registrar(async () =>
        json(429, { error: { type: "CALL_LIMIT_REACHED" } }),
      ).pey.lookup(PEY_ID),
    ).toEqual({ status: "retry", reason: "CALL_LIMIT_REACHED" });
    expect(
      await registrar(async () =>
        json(200, { id: PLATFORM, codiStatus: "ACTIVE" }),
      ).pey.lookup(PEY_ID),
    ).toMatchObject({ status: "retry" });
    const { pey, transport } = registrar(async () => json(200, {}));
    expect(await pey.lookup("../x")).toEqual({ status: "not_found" });
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("cobro a la cuenta propia del consultorio", () => {
  const charge = {
    id: "abcdef0123456789",
    operatorId: "op1",
    patient: { id: "p", alias: "P", phone: "5511112222" },
    amountMinor: 1000,
    concept: "Consulta",
    appointmentAt: "2026-12-11T12:00:00Z",
    createdAt: "2026-12-10T12:00:00Z",
    draftExpiresAt: "2026-12-10T13:00:00Z",
    status: "sending",
    attendance: "pending",
    approvedAt: "2026-12-10T12:00:00Z",
  } as unknown as Charge;

  async function bodyWith(bankAccountFor?: () => Promise<string | undefined>) {
    const transport = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        json(200, {}),
    );
    await createPeyGateway({
      apiKey: "sk_test",
      bankAccountId: PLATFORM,
      ...(bankAccountFor ? { bankAccountFor } : {}),
      transport: transport as unknown as typeof fetch,
    }).create(charge);
    return JSON.parse(String(transport.mock.calls[0]?.[1]?.body));
  }

  it("usa la cuenta activa del consultorio y si no, la de la plataforma", async () => {
    expect((await bodyWith(async () => PEY_ID)).bankAccountId).toBe(PEY_ID);
    expect((await bodyWith(async () => undefined)).bankAccountId).toBe(
      PLATFORM,
    );
    expect((await bodyWith()).bankAccountId).toBe(PLATFORM);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      (
        await bodyWith(async () => {
          throw new Error("mongo");
        })
      ).bankAccountId,
    ).toBe(PLATFORM);
    expect((await bodyWith(async () => "no-ulid")).bankAccountId).toBe(
      PLATFORM,
    );
  });

  it("required: sin CLABE propia activa no llama a pey ni cae en la plataforma", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const own of [
      async () => undefined,
      async () => "no-ulid",
      async () => {
        throw new Error("mongo");
      },
    ]) {
      const transport = vi.fn(async () => json(200, {}));
      const gateway = createPeyGateway({
        apiKey: "sk_test",
        bankAccountId: PLATFORM,
        bankAccountFor: own,
        requireOwnAccount: true,
        transport: transport as unknown as typeof fetch,
      });
      expect(await gateway.create(charge)).toEqual({
        status: "rejected",
        reason: OWN_ACCOUNT_PENDING,
      });
      expect(await gateway.createQr?.(charge)).toEqual({
        status: "rejected",
        reason: OWN_ACCOUNT_PENDING,
      });
      expect(transport).not.toHaveBeenCalled();
    }
  });

  it("devuelve la cuenta usada para guardarla en el cobro", async () => {
    const transport = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/codi/pn")
        ? json(200, {
            transactionId: "01JBAVWE4NS5TGXHWGMX3KH23R",
            codiId: "12345678901234567890",
          })
        : json(201, { id: "qr123456" }),
    );
    const gateway = createPeyGateway({
      apiKey: "sk_test",
      bankAccountId: PLATFORM,
      bankAccountFor: async () => PEY_ID,
      requireOwnAccount: true,
      transport: transport as unknown as typeof fetch,
    });
    expect(await gateway.create(charge)).toMatchObject({
      status: "accepted",
      bankAccountId: PEY_ID,
    });
    expect(await gateway.createQr?.(charge)).toMatchObject({
      status: "accepted",
      bankAccountId: PEY_ID,
    });
  });
});
