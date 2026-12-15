import {
  type ChatTask,
  memoryAssistantStore,
  memoryPayments,
  memorySoulStore,
  type PlannerRequest,
  soulForPrompt,
} from "@encorto/application";
import { expect, it, vi } from "vitest";
import { createInterpreter } from "./interpret.js";
import type { PaymentPorts } from "./ports.js";

// El worker le pasa al asistente el alma (D18) y, solo si puede mandar
// mensajes a pacientes, la ventana de 24 h para los pasos `Mensaje` (D17).
const NOW = new Date("2026-12-14T18:00:00.000Z");
const ana = {
  alias: "Ana",
  phone: "5512345678",
  consent: true,
  reminders: true,
};
const soul = {
  voice: "formal" as const,
  treatment: "usted" as const,
  introduction: "Consultorio de la Dra. Ana",
  rules: "No agendo domingos",
};

function ports(extra: Partial<PaymentPorts>) {
  const seen: PlannerRequest[] = [];
  const plan = vi.fn(async (req: PlannerRequest) => {
    seen.push(req);
    return {
      reply: "Le propongo escribirle.",
      steps: [
        `Mensaje ${ana.phone} | Buenas tardes, Ana. ¿Le acomoda a las 5?`,
      ],
    };
  });
  const assistant = memoryAssistantStore();
  const value = {
    simulated: false,
    llm: { plan, propose: vi.fn() },
    store: memoryPayments([ana]),
    gateway: { create: vi.fn(), get: vi.fn() },
    assistant,
    now: () => NOW,
    ...extra,
  } as unknown as PaymentPorts;
  return { value, seen, assistant };
}

const task = { id: "task-1", operatorId: "op-1" } as ChatTask;
const allowed = async () => true;
const proposal = { kind: "proposal" as const, text: "Escríbele a Ana" };
const window = { lastInbound: async () => new Date(NOW.getTime() - 60_000) };
const patients = {
  send: { send: vi.fn() },
  clinic: async () => "Consultorio",
} as unknown as NonNullable<PaymentPorts["patients"]>;

it("con alma y flujo de cita: el alma llega citada y el Mensaje entra al plan", async () => {
  const p = ports({
    soul: memorySoulStore({
      ...soul,
      updatedAt: NOW.toISOString(),
      updatedBy: "op-1",
    }),
    patientWindow: window,
    patients,
  });
  await createInterpreter(p.value)(proposal, task, allowed);
  expect(p.seen[0]?.soul).toBe(soulForPrompt(soul));
  expect(p.assistant.plans[0]?.steps.map((s) => s.kind)).toEqual(["message"]);
});

it("sin remitente a pacientes el Mensaje se rechaza y sin alma no hay bloque", async () => {
  const p = ports({ patientWindow: window });
  const reply = await createInterpreter(p.value)(proposal, task, allowed);
  expect(p.seen[0]?.soul).toBeUndefined();
  expect(p.assistant.plans).toEqual([]);
  expect(reply).toMatch(/Descarté 1 paso/);
});

it("pasa los datos del negocio de la operadora al asistente", async () => {
  const business = vi.fn(async () => ({
    priceMinor: 50000,
    depositMinor: 20000,
    specialty: "estudio o taller",
  }));
  const p = ports({ business });
  await createInterpreter(p.value)(proposal, task, allowed);
  expect(business).toHaveBeenCalledWith("op-1");
  expect(JSON.parse(p.seen[0]?.business ?? "{}")).toMatchObject({
    datos_del_negocio: {
      llamar_a_quien_atiende: "cliente",
      precio_habitual: "500.00",
      anticipo_habitual: "200.00",
    },
  });
});
