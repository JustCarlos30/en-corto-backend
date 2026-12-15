import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountStore,
  confirmSignup,
  createOperatorRegistry,
  parseSignup,
  validClabe,
} from "./index.js";

const CLABE = "002010077777777771";
const now = new Date("2026-12-10T12:00:00Z");
const form = {
  nombre: " Ana   López ",
  consultorio: "Nutri Ana",
  especialidad: "",
  precio: 650,
  anticipo: "200.5",
  clabe: "0020 1007 7777 7777 71",
  titular: "Ana López",
};

function accountsDouble(over: Partial<AccountStore> = {}) {
  return {
    touch: vi.fn(async () => "ok" as const),
    get: vi.fn(async () => null),
    active: vi.fn(async () => [] as Account[]),
    saveLead: vi.fn(async () => {}),
    saveDraft: vi.fn(async () => {}),
    completeSignup: vi.fn(
      async (): Promise<Account | null | "clabe_taken"> => null,
    ),
    clabeInUse: vi.fn(async () => false),
    setPlatformClabeOwner: vi.fn(async () => {}),
    setChannel: vi.fn(async () => {}),
    setBank: vi.fn(async () => {}),
    pendingBanks: vi.fn(async () => [] as Account[]),
    ...over,
  } satisfies AccountStore;
}

describe("alta", () => {
  it("valida la CLABE con su dígito verificador", () => {
    expect(validClabe(CLABE)).toBe(true);
    expect(validClabe("002010077777777772")).toBe(false);
    expect(validClabe("00201007777777777")).toBe(false);
  });

  it("normaliza el formulario a centavos y rechaza datos malos con un mensaje claro", () => {
    expect(parseSignup(form)).toEqual({
      name: "Ana López",
      clinic: "Nutri Ana",
      priceMinor: 65_000,
      depositMinor: 20_050,
      clabe: CLABE,
      holder: "Ana López",
    });
    expect(parseSignup({ ...form, anticipo: 700 })).toMatch(/anticipo/);
    expect(parseSignup({ ...form, precio: "1.005" })).toMatch(/precio/);
    expect(parseSignup({ ...form, clabe: "123" })).toBe("Revisa tu CLABE.");
  });

  it("activa solo con un borrador válido y le da su propio consultorio", async () => {
    const profile = parseSignup(form);
    if (typeof profile === "string") throw new Error(profile);
    const none = accountsDouble();
    expect(await confirmSignup(none, "prospect-op", now)).toBeNull();
    expect(none.completeSignup).not.toHaveBeenCalled();
    const accounts = accountsDouble({
      get: vi.fn(async () => ({
        operatorId: "prospect-op",
        phone: "5215500000000",
        status: "prospecto" as const,
        draft: profile,
        createdAt: now.toISOString(),
      })),
    });
    await confirmSignup(accounts, "prospect-op", now);
    const [op, saved, businessId] =
      vi.mocked(accounts.completeSignup).mock.calls[0] ?? [];
    expect(op).toBe("prospect-op");
    expect(saved).toEqual(profile);
    expect(businessId).toMatch(/^c[0-9a-f]{20}$/);
  });
});

describe("registro de operadoras", () => {
  it("une fijas y cuentas activas; las fijas no tienen consultorio propio", async () => {
    const active: Account = {
      operatorId: "nueva",
      phone: "5215512345678",
      status: "activa",
      businessId: "c0123456789abcdef0123",
      createdAt: now.toISOString(),
    };
    const registry = createOperatorRegistry(
      new Map([["fija", "524761509858"]]),
      accountsDouble({ active: vi.fn(async () => [active]) }),
    );
    expect(registry.has("nueva")).toBe(false);
    await registry.refresh();
    expect(registry.has("nueva")).toBe(true);
    expect(registry.get("fija")).toEqual({ phone: "524761509858" });
    expect(registry.get("nueva")?.businessId).toBe(active.businessId);
    expect(registry.has("prospecto")).toBe(false);
  });
  it("lookup encuentra en Mongo una cuenta activada por otro proceso y la agrega", async () => {
    const active: Account = {
      operatorId: "recien",
      phone: "",
      status: "activa",
      businessId: "c0123456789abcdef0123",
      createdAt: now.toISOString(),
    };
    const get = vi.fn(async (id: string) =>
      id === "recien"
        ? active
        : id === "prospecto"
          ? { ...active, operatorId: id, status: "prospecto" as const }
          : null,
    );
    const registry = createOperatorRegistry(
      new Map([
        ["fija", "524761509858"],
        ["fija-google", ""],
      ]),
      accountsDouble({ get }),
    );
    await registry.refresh();
    expect(registry.has("recien")).toBe(false);
    expect(await registry.lookup("recien")).toEqual({
      phone: "",
      businessId: active.businessId,
    });
    expect(registry.has("recien")).toBe(true);
    // Ya en memoria: no vuelve a Mongo.
    await registry.lookup("recien");
    expect(get).toHaveBeenCalledTimes(1);
    // Prospectos y desconocidas no operan; las fijas no van a Mongo.
    expect(await registry.lookup("prospecto")).toBeUndefined();
    expect(await registry.lookup("nadie")).toBeUndefined();
    expect(registry.has("prospecto")).toBe(false);
    expect(await registry.lookup("fija")).toEqual({ phone: "524761509858" });
    expect(await registry.lookup("fija-google")).toEqual({ phone: "" });
    expect(get).toHaveBeenCalledTimes(3);
  });
});
