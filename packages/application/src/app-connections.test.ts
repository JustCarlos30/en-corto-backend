import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  appBank,
  captureAppReturn,
  completeFromApp,
  connectFromApp,
  hashSecret,
  memoryConnectionStore,
  type OAuthProvider,
  openCode,
  retryBankRegistration,
  sealCode,
  type TokenCipher,
} from "./index.js";

const now = new Date("2026-12-14T18:00:00Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const secret = (n: number) => Buffer.alloc(32, n).toString("base64url");

const cipher: TokenCipher = {
  seal: async (plaintext, aad) => ({
    ciphertext: Buffer.from(JSON.stringify([aad, plaintext])).toString(
      "base64",
    ),
    key: "test",
  }),
  open: async () => "",
};

function google(): OAuthProvider {
  return {
    provider: "google-calendar",
    scopes: ["calendar.events"],
    authorizeUrl: ({ state, challenge }) =>
      `https://accounts.google.com/auth?state=${state}&code_challenge=${challenge}`,
    exchange: vi.fn(async () => ({
      refreshToken: "refresh",
      accessToken: "access",
      scopes: ["calendar.events"],
    })),
    account: async () => "ana@example.com",
    refresh: async () => "invalid",
    revoke: async () => true,
  };
}

describe("código sellado con el ticket", () => {
  it("solo abre con el mismo ticket y el mismo state", () => {
    const sealed = sealCode("4/code", secret(1), "state-hash");
    expect(sealed.data).not.toContain("4/code");
    expect(openCode(sealed, secret(1), "state-hash")).toBe("4/code");
    expect(openCode(sealed, secret(2), "state-hash")).toBeNull();
    expect(openCode(sealed, secret(1), "other")).toBeNull();
    expect(
      openCode(
        { ...sealed, tag: secret(3).slice(0, 22) },
        secret(1),
        "state-hash",
      ),
    ).toBeNull();
  });
});

describe("conectar con bearer (D8)", () => {
  async function begin() {
    const requests = memoryConnectionStore();
    const own = memoryConnectionStore();
    const providers = new Map([["google-calendar" as const, google()]]);
    const started = await connectFromApp({
      store: own,
      requests,
      providers,
      provider: "google-calendar",
      operatorId: "op-1",
      sessionId: "s-1",
      returnTo: "app",
      now,
    });
    if (!started || started === "connected") throw new Error("no start");
    const state = new URL(started.url).searchParams.get("state") ?? "";
    return { requests, own, providers, started, state };
  }

  it("liga la solicitud a la operadora y a la sesión; nunca guarda secretos en claro", async () => {
    const { requests, started, state } = await begin();
    const [req] = requests.requests;
    expect(req).toMatchObject({
      operatorId: "op-1",
      sessionId: "s-1",
      returnTo: "app",
      status: "started",
      stateHash: hashSecret(state),
      bindingHash: hashSecret(started.binding),
    });
    expect(JSON.stringify(req)).not.toContain(started.binding);
    expect(started.expiresAt).toBe(later(600_000).toISOString());
  });

  it("captura una vez, canjea una vez y solo con todo correcto", async () => {
    const { requests, own, providers, started, state } = await begin();
    expect(
      await captureAppReturn({ requests, state: secret(9), code: "x", now }),
    ).toBeNull();
    const back = await captureAppReturn({ requests, state, code: "4/c", now });
    expect(back).toMatchObject({ result: "autorizado", returnTo: "app" });
    expect(requests.requests[0]?.code?.data).not.toContain("4/c");
    expect(
      await captureAppReturn({ requests, state, code: "4/c", now }),
    ).toMatchObject({ result: "vencido" });
    const base = {
      requests,
      providers,
      cipher,
      target: { store: own, businessId: "biz-1" },
      mode: "preview",
      operatorId: "op-1",
      sessionId: "s-1",
      provider: "google-calendar" as const,
      state,
      ticket: back?.ticket,
      binding: started.binding,
      now,
    };
    for (const wrong of [
      { operatorId: "op-2" },
      { sessionId: "s-2" },
      { binding: secret(4) },
      { ticket: secret(5) },
      { state: secret(6) },
      { binding: "short" },
      { now: later(5 * 60_000) },
    ])
      expect(await completeFromApp({ ...base, ...wrong })).toBe("rejected");
    expect(await completeFromApp(base)).toBe("connected");
    expect(await own.get("google-calendar")).toMatchObject({
      status: "active",
      connectedBy: "op-1",
      account: "ana@example.com",
    });
    expect(await completeFromApp(base)).toBe("rejected");
  });

  it("el regreso con error deja la solicitud usada", async () => {
    const { requests, state } = await begin();
    expect(
      await captureAppReturn({ requests, state, code: null, now }),
    ).toMatchObject({ result: "cancelado", returnTo: "app" });
    expect(requests.requests[0]?.status).toBe("done");
  });
});

describe("banco visible y reintentable desde la app", () => {
  const profile = {
    name: "Ana",
    clinic: "Nutri Ana",
    priceMinor: 65_000,
    depositMinor: 0,
    clabe: "002010077777777771",
    holder: "Ana López",
  };
  const account = (bank?: Account["bank"]): Account => ({
    operatorId: "op-1",
    phone: "5512345678",
    status: "activa",
    businessId: "biz-1",
    profile,
    ...(bank ? { bank } : {}),
    createdAt: now.toISOString(),
  });

  it("explica cada estado y solo deja reintentar el rechazo", () => {
    expect(appBank({ status: "rechazada", reason: "CODI_ERROR" })).toEqual({
      status: "rechazada",
      reason: "CODI_ERROR",
      message: expect.stringContaining("Banxico"),
      canRetry: true,
    });
    expect(
      appBank({ status: "pendiente", reason: "RED", codiStatus: "PENDING" }),
    ).toEqual({
      status: "pendiente",
      codiStatus: "PENDING",
      message: expect.stringContaining("5 días hábiles"),
      canRetry: false,
    });
    expect(appBank(undefined)).toMatchObject({
      status: "por-registrar",
      canRetry: false,
    });
  });

  it("rechazada sin peyId vuelve a la fila; con peyId se vuelve a consultar", async () => {
    const retryBank = vi.fn(async (_id, _expected, next) =>
      account(next as Account["bank"]),
    );
    const fresh = await retryBankRegistration(
      {
        get: async () => account({ status: "rechazada", reason: "X" }),
        retryBank,
      },
      "op-1",
      now,
    );
    expect(fresh).toMatchObject({ status: "queued" });
    expect(retryBank).toHaveBeenLastCalledWith(
      "op-1",
      { clabe: profile.clabe, holder: profile.holder, status: "rechazada" },
      { status: "por-registrar", updatedAt: now.toISOString() },
      now,
    );
    await retryBankRegistration(
      {
        get: async () =>
          account({
            status: "rechazada",
            peyId: "01PEY",
            reason: "CODI_ERROR",
          }),
        retryBank,
      },
      "op-1",
      now,
    );
    expect(retryBank.mock.lastCall?.[2]).toEqual({
      peyId: "01PEY",
      status: "pendiente",
      registeredAt: now.toISOString(),
      nextAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
  });

  it("en curso es idempotente; activa y manual no se reintentan", async () => {
    const retryBank = vi.fn(async () => null);
    for (const status of ["por-registrar", "registrando", "pendiente"] as const)
      expect(
        await retryBankRegistration(
          { get: async () => account({ status }), retryBank },
          "op-1",
          now,
        ),
      ).toMatchObject({ status: "queued" });
    for (const status of ["activa", "pendiente-manual"] as const)
      expect(
        await retryBankRegistration(
          { get: async () => account({ status }), retryBank },
          "op-1",
          now,
        ),
      ).toMatchObject({ status: "not_retryable" });
    expect(retryBank).not.toHaveBeenCalled();
    // Cambió a la vez (otra CLABE u otro estado): conflicto.
    expect(
      await retryBankRegistration(
        { get: async () => account({ status: "rechazada" }), retryBank },
        "op-1",
        now,
      ),
    ).toBe("conflict");
    // Cuenta anterior al registro (sin `bank`): también entra a la fila.
    await retryBankRegistration(
      { get: async () => account(), retryBank },
      "op-1",
      now,
    );
    expect(retryBank).toHaveBeenLastCalledWith(
      "op-1",
      expect.objectContaining({ status: null }),
      { status: "por-registrar", updatedAt: now.toISOString() },
      now,
    );
  });
});
