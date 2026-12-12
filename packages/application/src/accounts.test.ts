import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountStore,
  type AssistantStore,
  type ChatTask,
  type Planner,
  answerProspect,
  confirmSignup,
  createOperatorRegistry,
  isPlanPrompt,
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
    saveDraft: vi.fn(async () => {}),
    completeSignup: vi.fn(async () => null),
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
});

describe("agente prospecto", () => {
  it("valida en el servidor, guarda el borrador y el sistema agrega el resumen", async () => {
    const accounts = accountsDouble();
    const assistant = assistantDouble();
    const seen: string[] = [];
    const planner: Planner = async (req) => {
      seen.push(await req.runSkill("preparar_alta", { ...form, clabe: "123" }));
      seen.push(
        await req.runSkill("preparar_alta", { ...form, precio: "$650 MXN" }),
      );
      return { reply: "Revisa tus datos, Ana.", steps: [] };
    };
    const reply = await answerProspect({
      task: proposal("mi clabe es 0020 1007 7777 7777 71"),
      accounts,
      assistant,
      planner,
      now,
    });
    expect(seen[0]).toMatch(/Dato inválido: Revisa tu CLABE/);
    expect(accounts.saveDraft).toHaveBeenCalledTimes(1);
    expect(reply).toMatch(/^Revisa tus datos, Ana\./);
    expect(reply).toContain("*Nutri Ana*");
    expect(reply).toContain("Consulta *$650.00* · anticipo *$200.50*");
    expect(reply).toContain("CLABE ··7771 (Ana López)");
    expect(reply).not.toContain(CLABE);
    expect(reply).toMatch(/Responde \*Sí\* o \*No\*$/);
    expect(isPlanPrompt(reply)).toBe(true);
  });

  it("con Sí al resumen activa la cuenta; con No borra el borrador", async () => {
    const profile = parseSignup(form);
    if (typeof profile === "string") throw new Error(profile);
    const prospect: Account = {
      operatorId: "prospect-op",
      phone: "5215500000000",
      status: "prospecto",
      draft: profile,
      createdAt: now.toISOString(),
    };
    const activated: Account = {
      ...prospect,
      status: "activa",
      businessId: "c0123456789abcdef0123",
    };
    const accounts = accountsDouble({
      get: vi.fn(async () => prospect),
      completeSignup: vi.fn(async () => activated),
    });
    const onActivated = vi.fn();
    const yes: ChatTask = {
      ...proposal(""),
      operation: { kind: "approvePlan", items: "all", text: "Sí" },
    };
    const planner = vi.fn<Planner>();
    expect(
      await answerProspect({
        task: yes,
        accounts,
        assistant: assistantDouble(),
        planner,
        now,
        onActivated,
      }),
    ).toMatch(/cuenta ya está lista/);
    expect(onActivated).toHaveBeenCalledWith(activated);
    expect(planner).not.toHaveBeenCalled();
    const no: ChatTask = {
      ...proposal(""),
      operation: { kind: "discardPlan", text: "No" },
    };
    expect(
      await answerProspect({
        task: no,
        accounts,
        assistant: assistantDouble(),
        now,
      }),
    ).toMatch(/qué dato corrijo/);
    expect(accounts.saveDraft).toHaveBeenCalledWith("prospect-op", null);
  });

  it("sin modelo o sin texto da la bienvenida; un medio pide texto", async () => {
    const base = {
      accounts: accountsDouble(),
      assistant: assistantDouble(),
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
