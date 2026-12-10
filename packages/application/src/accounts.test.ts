import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountStore,
  type AssistantStore,
  type ChatTask,
  type Planner,
  answerProspect,
  completeSignup,
  createOperatorRegistry,
  hashSignupToken,
  parseSignup,
  processNextOperatorCommand,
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
    startSignup: vi.fn(async () => {}),
    completeSignup: vi.fn(async () => "expired" as const),
    setChannel: vi.fn(async () => {}),
    setBank: vi.fn(async () => {}),
    pendingBanks: vi.fn(async () => [] as Account[]),
    ...over,
  } satisfies AccountStore;
}

function assistantDouble() {
  return {
    conversation: vi.fn(async () => []),
    appendConversation: vi.fn(async () => {}),
  } as unknown as AssistantStore & {
    appendConversation: ReturnType<typeof vi.fn>;
  };
}

const proposal = (text: string): ChatTask => ({
  id: "m1",
  operatorId: "prospect-op",
  command: "operacion",
  grantId: null,
  operation: { kind: "proposal", text },
});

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

  it("solo consulta el store con un token bien formado y guarda su hash", async () => {
    const accounts = accountsDouble();
    expect(await completeSignup(accounts, { token: "corto" }, form, now)).toBe(
      "expired",
    );
    expect(accounts.completeSignup).not.toHaveBeenCalled();
    const token = "a".repeat(43);
    await completeSignup(accounts, { token }, form, now);
    const [via, , businessId] =
      vi.mocked(accounts.completeSignup).mock.calls[0] ?? [];
    expect(via).toBe(hashSignupToken(token));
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
});

describe("agente prospecto", () => {
  it("crea el enlace con la herramienta y el sistema lo agrega, no el modelo", async () => {
    const accounts = accountsDouble();
    const assistant = assistantDouble();
    const planner: Planner = async (req) => {
      await req.runSkill("crear_enlace_alta", {
        nombre: "Ana",
        consultorio: "Nutri Ana",
      });
      return { reply: "¡Listo, Ana! Tu enlace va abajo.", steps: [] };
    };
    const reply = await answerProspect({
      task: proposal("Soy Ana de Nutri Ana"),
      accounts,
      assistant,
      planner,
      origin: "https://encorto.test",
      now,
    });
    expect(reply).toMatch(/^¡Listo, Ana!/);
    expect(reply).toMatch(/https:\/\/encorto\.test\/alta#t=[A-Za-z0-9_-]{43}$/);
    expect(accounts.saveLead).toHaveBeenCalledWith("prospect-op", {
      name: "Ana",
      clinic: "Nutri Ana",
    });
    // El enlace es de un solo uso: no queda en la conversación guardada.
    const saved = JSON.stringify(assistant.appendConversation.mock.calls);
    expect(saved).not.toContain("/alta#t=");
  });

  it("sin modelo o sin texto da la bienvenida; un medio pide texto", async () => {
    const base = {
      accounts: accountsDouble(),
      assistant: assistantDouble(),
      origin: "https://encorto.test",
      now,
    };
    expect(await answerProspect({ ...base, task: proposal("hola") })).toMatch(
      /consultorio\?$/,
    );
    const media: ChatTask = {
      ...proposal(""),
      operation: {
        kind: "media",
        mediaId: "x",
        mediaType: "image",
        caption: "",
      },
    };
    expect(await answerProspect({ ...base, task: media })).toMatch(
      /solo leo texto/,
    );
  });

  it("un número sin cuenta no pasa por la sesión: lo atiende el prospecto", async () => {
    const task = proposal("hola");
    const chat = {
      enqueue: vi.fn(),
      claim: vi.fn(async () => task),
      authorized: vi.fn(async () => true),
      signOut: vi.fn(),
      finish: vi.fn(),
    };
    const reply = vi.fn(async () => {});
    const operation = vi.fn(async () => "operación");
    await processNextOperatorCommand({
      chat,
      mode: "live",
      templates: {} as never,
      claimTemplate: vi.fn(),
      sender: null,
      hasPatient: false,
      hasOperator: () => false,
      usage: vi.fn(),
      latestReply: vi.fn(async () => null),
      reply,
      now: () => now,
      operation,
      prospect: async () => "bienvenida",
    });
    expect(reply).toHaveBeenCalledWith(task.operatorId, task.id, "bienvenida");
    expect(operation).not.toHaveBeenCalled();
    expect(chat.authorized).not.toHaveBeenCalled();
    expect(chat.finish).toHaveBeenCalledWith(task.id, "done", now);
  });
});
