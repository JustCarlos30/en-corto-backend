import type { AddressInfo } from "node:net";
import {
  APP_ACCESS_MS,
  APP_REFRESH_MS,
  type Charge,
  memoryAppSessions,
  memoryAssistantStore,
  memoryChargeRequests,
  memoryEventOutbox,
  memoryPayments,
  type PatientSender,
  type PatientWindow,
  type PaymentStore,
  runChargeRequests,
  runQueuedPlan,
  sendPatientMessage,
  type TemplateStore,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../../../index.js";
import { hashAppToken } from "../authenticate.js";
import { composePlansCharges, readOnlyPayments } from "../compose/plans.js";
import type { V1Dependencies } from "../types.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const ACCESS = "a".repeat(43);
const OTHER = "o".repeat(43);
const COBRO = "Cobrar Ana López | 650 | 2026-12-15T10:00:00-06:00 | Consulta";
const PUBLIC_ID = "0123456789abcdef01234567";
const ana = {
  alias: "Ana López",
  phone: "5512345678",
  consent: true,
  reminders: true,
};

const templates: TemplateStore = {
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

const draft = (
  id: string,
  appointmentAt: string,
  extra: Partial<Charge> = {},
): Charge => ({
  id,
  operatorId: "op-1",
  patient: ana,
  amountMinor: 65000,
  concept: "Consulta",
  appointmentAt,
  createdAt: NOW.toISOString(),
  draftExpiresAt: new Date(NOW.getTime() + 600_000).toISOString(),
  status: "draft",
  attendance: "scheduled",
  ...extra,
});

async function fixture(
  options: {
    wait?: number;
    charges?: Charge[];
    /** Último mensaje entrante por teléfono (ventana de WhatsApp). */
    inbound?: Record<string, Date>;
    /**
     * `patient_inbox` de cada consultorio, por la composición real
     * (`composePlansCharges({ patientWindow })`, como main.ts).
     */
    window?: Map<string, Map<string, Date>>;
  } = {},
) {
  const appSessions = memoryAppSessions();
  for (const [token, operatorId, phone] of [
    [ACCESS, "op-1", "5512345678"],
    [OTHER, "op-2", "5587654321"],
  ] as const)
    await appSessions.open({
      operatorId,
      phone,
      scope: "operator",
      accessHash: hashAppToken(token),
      refreshHash: hashAppToken(`${token}r`),
      now: NOW,
      accessExpiresAt: new Date(NOW.getTime() + APP_ACCESS_MS),
      refreshExpiresAt: new Date(NOW.getTime() + APP_REFRESH_MS),
    });
  const assistant = memoryAssistantStore();
  const store = memoryPayments([ana], options.charges ?? []);
  const other = memoryPayments([], [draft("b000000000000001", "2026-12-15")]);
  const events = memoryEventOutbox();
  const requests = memoryChargeRequests();
  /** Toda escritura del api en cobros (no debe haber ninguna). */
  const writes: string[] = [];
  const spy = (target: PaymentStore) =>
    new Proxy(target, {
      get(t, key, receiver) {
        const value = Reflect.get(t, key, receiver);
        if (
          typeof value === "function" &&
          !["get", "list", "patients", "allPatients"].includes(String(key))
        )
          writes.push(String(key));
        return value;
      },
    });
  const tenants = new Map([
    ["biz-1", { store, assistant, requests }],
    [
      "biz-2",
      {
        store: other,
        assistant: memoryAssistantStore(),
        requests: memoryChargeRequests(),
      },
    ],
  ]);
  const scope = (id: string) => {
    const t = tenants.get(id);
    if (!t) throw new Error("scope");
    return {
      openPaymentStore: async () => spy(t.store),
      openAssistantStore: async () => t.assistant,
      openPatientDirectory: async () => ({
        page: async () => null,
        byId: async () => null,
        history: async () => ({ charges: [], verifiedPayments: 0, missed: 0 }),
        idsByPhone: async (phones: readonly string[]) =>
          new Map(
            phones
              .filter((p) => p === ana.phone)
              .map((p) => [p, PUBLIC_ID] as const),
          ),
      }),
      openChargeRequests: async () => t.requests,
    };
  };
  const composed = composePlansCharges({
    mongo: { ...scope("biz-1"), forBusiness: scope },
    platformBusinessId: "biz-1",
    events,
    approvalWaitMs: options.wait ?? 0,
    ...(options.window
      ? {
          patientWindow: (businessId: string) => ({
            lastInbound: async (phone: string) =>
              options.window?.get(businessId)?.get(phone) ?? null,
          }),
        }
      : {}),
  });
  const limiter = vi.fn(async () => 0);
  const v1: V1Dependencies = {
    appSessions,
    operators: {
      async resolve(id) {
        return id === "op-1"
          ? { businessId: "biz-1", phone: "5512345678" }
          : id === "op-2"
            ? { businessId: "biz-2", phone: "5587654321" }
            : null;
      },
    },
    limiter,
    ...composed,
    plans: {
      ...composed.plans,
      approvalPollMs: 10,
      ...(options.inbound
        ? {
            messages: async (businessId: string) => ({
              lastInbound: async (phone: string) =>
                businessId === "biz-1"
                  ? (options.inbound?.[phone] ?? null)
                  : null,
            }),
          }
        : {}),
    },
    charges: { ...composed.charges, pollMs: 10 },
  };
  const server = createApi({
    store: templates,
    mode: "preview",
    now: () => NOW.toISOString(),
    v1,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (
    path: string,
    init: { method?: string; body?: unknown; token?: string } = {},
  ) =>
    fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${init.token ?? ACCESS}`,
        ...(init.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  return { call, assistant, store, events, limiter, requests, writes };
}

type Json = Record<string, unknown> & {
  error?: { code: string; message: string };
};
const json = async (res: Response) => (await res.json()) as Json;

describe("/v1/plans", () => {
  it("propone, lista, consulta y rechaza; nada se ejecuta", async () => {
    const { call, store, events, limiter, writes } = await fixture();
    const created = await call("/v1/plans", {
      method: "POST",
      body: { steps: [COBRO] },
    });
    expect(created.status).toBe(201);
    const plan = await json(created);
    expect(plan).toMatchObject({
      status: "pending",
      source: "app",
      steps: [{ n: 1, kind: "chargeNew", state: "pending" }],
    });
    expect(limiter).toHaveBeenCalledWith("plans.create", "op-1", NOW);
    expect(events.events.map((e) => e.type)).toEqual(["plan.created"]);
    // Proponer escribe solo el plan: el borrador lo crea el worker al ejecutar.
    expect(store.charges).toEqual([]);

    const list = await json(await call("/v1/plans?status=pending"));
    expect(list).toEqual({ items: [plan], nextCursor: null });
    expect((await call(`/v1/plans/${plan.id}`)).status).toBe(200);
    // Otro consultorio no lo ve.
    expect((await call(`/v1/plans/${plan.id}`, { token: OTHER })).status).toBe(
      404,
    );
    const rejected = await call(`/v1/plans/${plan.id}/reject`, {
      method: "POST",
    });
    expect(rejected.status).toBe(204);
    const again = await call(`/v1/plans/${plan.id}/reject`, { method: "POST" });
    expect(again.status).toBe(409);
    expect((await json(again)).error?.code).toBe("conflict");
    expect((await json(await call(`/v1/plans/${plan.id}`))).status).toBe(
      "rejected",
    );
    expect(events.events.at(-1)).toMatchObject({
      type: "plan.updated",
      operatorId: "op-1",
      data: { planId: plan.id, status: "rejected" },
    });
    expect(store.charges).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("422 con el paso inválido y 400 con un cuerpo fuera del contrato", async () => {
    const { call, events } = await fixture();
    const bad = await call("/v1/plans", {
      method: "POST",
      body: { steps: [COBRO, "Aprobar todo"] },
    });
    expect(bad.status).toBe(422);
    expect((await json(bad)).error).toEqual({
      code: "unprocessable",
      message: expect.stringContaining("Paso 2"),
    });
    for (const body of [
      { steps: [] },
      { steps: ["x".repeat(301)] },
      { steps: [COBRO], extra: true },
      { steps: "Cobrar" },
    ])
      expect((await call("/v1/plans", { method: "POST", body })).status).toBe(
        400,
      );
    expect((await call("/v1/plans?status=nope")).status).toBe(400);
    expect((await call("/v1/plans?cursor=%%%")).status).toBe(400);
    expect(events.events).toEqual([]);
  });

  it("aprobar: 409 si no es el plan vigente; el worker ejecuta durante la espera", async () => {
    const { call, assistant, store, events, writes } = await fixture({
      wait: 2000,
    });
    const first = await json(
      await call("/v1/plans", { method: "POST", body: { steps: [COBRO] } }),
    );
    const second = await json(
      await call("/v1/plans", {
        method: "POST",
        body: { steps: [COBRO, "Recuerda Ana | tardes"] },
      }),
    );
    const stale = await call(`/v1/plans/${first.id}/approve`, {
      method: "POST",
    });
    expect(stale.status).toBe(409);
    expect(
      (await call("/v1/plans/nope/approve", { method: "POST" })).status,
    ).toBe(404);
    expect(
      (
        await call(`/v1/plans/${second.id}/approve`, {
          method: "POST",
          body: { steps: [0] },
        })
      ).status,
    ).toBe(400);

    // El worker (otro proceso) toma la cola mientras el api espera.
    const gateway = {
      create: vi.fn(async () => ({
        status: "accepted" as const,
        transactionId: "tx",
        codiId: "codi",
      })),
      get: async () => null,
    };
    const worker = setTimeout(() => {
      void runQueuedPlan({
        store,
        assistant,
        gateway,
        now: () => NOW,
        simulated: false,
        hasOperator: () => true,
        events,
        businessId: "biz-1",
      });
    }, 30);
    const approved = await call(`/v1/plans/${second.id}/approve`, {
      method: "POST",
      body: { steps: [1] },
    });
    clearTimeout(worker);
    expect(approved.status).toBe(200);
    const result = (await json(approved)).plan as Json & {
      steps: { state: string; result?: string }[];
    };
    expect(result.status).toBe("pending");
    expect(result.steps[0]).toMatchObject({
      state: "done",
      result: expect.stringContaining("CoDi"),
    });
    expect(result.steps[1]?.state).toBe("pending");
    expect(gateway.create).toHaveBeenCalledTimes(1);
    // El borrador lo creó y aprobó el worker, no el api.
    expect(store.charges).toHaveLength(1);
    expect(writes).toEqual([]);
    // Al aprobar (api) y al terminar de ejecutar (worker): `plan.updated`.
    expect(
      events.events.filter((e) => e.type === "plan.updated").map((e) => e.data),
    ).toContainEqual({ planId: second.id, status: "pending" });
    // El mismo paso no se aprueba dos veces.
    expect(
      (
        await call(`/v1/plans/${second.id}/approve`, {
          method: "POST",
          body: { steps: [1] },
        })
      ).status,
    ).toBe(409);
  });

  it("sin espera, los pasos aprobados salen pendientes hasta que corra el worker", async () => {
    const { call } = await fixture();
    const plan = await json(
      await call("/v1/plans", { method: "POST", body: { steps: [COBRO] } }),
    );
    const res = await call(`/v1/plans/${plan.id}/approve`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      plan: expect.objectContaining({
        status: "done",
        steps: [expect.objectContaining({ state: "pending" })],
      }),
    });
  });
});

describe("/v1/plans: estado actual del cobro de cada paso (D37)", () => {
  const SENT = "📨 Le mandé a *Ana López* su cita para apartarla.";
  /** Plan aprobado y ejecutado con un paso `charge` por cobro. */
  async function approvedPlan(
    assistant: ReturnType<typeof memoryAssistantStore>,
    ids: string[],
  ) {
    await assistant.savePlan({
      id: "plan-d37",
      operatorId: "op-1",
      source: "assistant",
      createdAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 600_000).toISOString(),
      steps: ids.map((chargeId, i) => ({
        n: i + 1,
        kind: "charge" as const,
        chargeId,
        summary: `Cobro ${i + 1}`,
      })),
    });
    await assistant.claimPlanSteps("op-1", "all", NOW, { planId: "plan-d37" });
    await assistant.recordPlanResults(
      "op-1",
      ids.map((chargeId, i) => ({
        n: i + 1,
        state: "done" as const,
        result: SENT,
        chargeId,
      })),
      "plan-d37",
    );
  }

  it("un cobro pagado sale hecho y pagado; el plan guardado no cambia", async () => {
    const paid = draft("c000000000000001", "2026-12-15T10:00:00-06:00", {
      status: "verified",
      verifiedAt: NOW.toISOString(),
      flow: { step: "paid", updatedAt: NOW.toISOString() },
    });
    const waiting = draft("c000000000000002", "2026-12-15T11:00:00-06:00", {
      status: "offered",
      flow: { step: "offer", updatedAt: NOW.toISOString() },
    });
    const confirmed = draft("c000000000000003", "2026-12-15T12:00:00-06:00", {
      status: "offered",
      flow: {
        step: "closed",
        confirmed: "yes",
        attendanceOnly: true,
        updatedAt: NOW.toISOString(),
      },
    });
    const cancelled = draft("c000000000000004", "2026-12-15T13:00:00-06:00", {
      status: "cancelled",
      attendance: "cancelled",
    });
    const f = await fixture({
      charges: [paid, waiting, confirmed, cancelled],
    });
    await approvedPlan(f.assistant, [
      paid.id,
      waiting.id,
      confirmed.id,
      cancelled.id,
    ]);
    const plan = await json(await f.call("/v1/plans/plan-d37"));
    expect(plan.steps).toEqual([
      {
        n: 1,
        kind: "charge",
        summary: "Cobro 1",
        state: "done",
        result: SENT,
        chargeState: {
          chargeId: paid.id,
          status: "paid",
          label: "Pagado, confirmado por el banco",
        },
      },
      expect.objectContaining({
        chargeState: {
          chargeId: waiting.id,
          status: "waiting",
          label: "Mandado, esperando al banco",
        },
      }),
      expect.objectContaining({
        chargeState: {
          chargeId: confirmed.id,
          status: "confirmed",
          label: "Confirmó su asistencia",
        },
      }),
      expect.objectContaining({
        chargeState: expect.objectContaining({ status: "cancelled" }),
      }),
    ]);
    // La lista dice lo mismo.
    const list = await json(await f.call("/v1/plans?status=done"));
    expect((list.items as Json[])[0]?.steps).toEqual(plan.steps);
    // Solo lectura: el api no escribió cobros ni tocó el plan.
    expect(f.writes).toEqual([]);
    const stored = await f.assistant.getPlan("plan-d37");
    expect(stored?.results[0]?.result).toBe(SENT);
  });
});

describe("/v1/plans: Mover y Mensaje desde formularios", () => {
  const moving = () =>
    draft("a000000000000001", "2026-12-15T10:00:00-06:00", {
      status: "offered",
      flow: { step: "moving", updatedAt: NOW.toISOString() },
    });
  const propose =
    (call: (p: string, i?: object) => Promise<Response>) =>
    async (steps: string[]) => {
      const res = await call("/v1/plans", { method: "POST", body: { steps } });
      return { status: res.status, body: await json(res) };
    };

  it("Mover con el Charge.id de GET /v1/charges; 422 si no es suya o la fecha pasó", async () => {
    const { call, writes, store } = await fixture({ charges: [moving()] });
    const listed = await json(await call("/v1/charges"));
    const [first] = listed.items as { id: string }[];
    const id = first?.id ?? "";
    const post = propose(call);
    const created = await post([`Mover ${id} | 2026-12-17T12:00:00-06:00`]);
    expect(created.status).toBe(201);
    expect(created.body.steps).toEqual([
      expect.objectContaining({
        kind: "move",
        state: "pending",
        summary: expect.stringContaining("Mover la cita de *Ana López*"),
      }),
    ]);
    // Cobro de otro consultorio (b000…): no existe para esta operadora.
    for (const [step, message] of [
      [
        "Mover b000000000000001 | 2026-12-17T12:00:00-06:00",
        "Paso 1: esa cita no existe o no es tuya.",
      ],
      [
        `Mover ${id} | 2026-12-01T12:00:00-06:00`,
        "Paso 1: la nueva fecha de la cita ya pasó.",
      ],
    ] as const) {
      const bad = await post([step]);
      expect(bad.status).toBe(422);
      expect(bad.body.error).toEqual({ code: "unprocessable", message });
    }
    expect(store.charges[0]?.appointmentAt).toBe("2026-12-15T10:00:00-06:00");
    expect(writes).toEqual([]);
  });

  it("Mensaje: 422 sin activar o con la ventana cerrada; 201 con texto exacto", async () => {
    const MSG = "Mensaje 5512345678 | Hola Ana, te espero mañana";
    const off = await fixture();
    expect((await propose(off.call)([MSG])).body.error).toEqual({
      code: "unprocessable",
      message:
        "Paso 1: los mensajes a clientes no están activados en tu negocio.",
    });
    const closed = await fixture({ inbound: {} });
    const shut = await propose(closed.call)([MSG]);
    expect(shut.status).toBe(422);
    expect(shut.body.error?.message).toContain(
      "la ventana de 24 h de WhatsApp con *Ana López* está cerrada",
    );
    const open = await fixture({
      inbound: { "5512345678": new Date(NOW.getTime() - 60_000) },
    });
    const created = await propose(open.call)([MSG]);
    expect(created.status).toBe(201);
    expect(created.body.steps).toEqual([
      expect.objectContaining({
        kind: "message",
        summary:
          "💬 Mensaje a *Ana López* · 55 1234 5678: «Hola Ana, te espero mañana»",
      }),
    ]);
    expect(open.writes).toEqual([]);
  });
});

describe("/v1/plans: Mensaje de punta a punta (api propone, worker envía)", () => {
  const MSG = "Mensaje 5512345678 | Hola Ana, ¿te queda a las 5?";
  const inbox = (last?: Date) =>
    new Map([
      ["biz-1", new Map(last ? [[ana.phone, last]] : [])],
      // El mismo teléfono escribió en otro consultorio: no abre la ventana aquí.
      ["biz-2", new Map([[ana.phone, NOW]])],
    ]);
  /** Lo que arma el worker (flows.ts) con el flujo de cita y la ventana. */
  function worker(
    f: Awaited<ReturnType<typeof fixture>>,
    window: Map<string, Map<string, Date>>,
  ) {
    const sent: { phone: string; text: string }[] = [];
    const patient: PatientSender = {
      send: vi.fn(async (phone, m) => {
        sent.push({ phone, text: m.text });
      }),
      sendImage: vi.fn(async () => {}),
      sendTemplate: vi.fn(async () => true),
      hasTemplate: vi.fn(() => true),
    };
    const inbound: PatientWindow = {
      lastInbound: async (phone) => window.get("biz-1")?.get(phone) ?? null,
    };
    const run = () =>
      runQueuedPlan({
        store: f.store,
        assistant: f.assistant,
        gateway: { create: vi.fn(), get: async () => null },
        now: () => NOW,
        simulated: false,
        hasOperator: () => true,
        events: f.events,
        businessId: "biz-1",
        message: (step) =>
          sendPatientMessage(
            {
              store: f.store,
              window: inbound,
              now: () => NOW,
              send: patient,
              simulated: false,
            },
            step,
          ),
      });
    return { sent, patient, run };
  }
  type Step = { kind: string; state: string; result?: string };

  it("propone, aprueba y el simulador de WhatsApp recibe el texto exacto", async () => {
    const window = inbox(new Date(NOW.getTime() - 3_600_000));
    const f = await fixture({ window, wait: 2000 });
    const w = worker(f, window);
    const created = await f.call("/v1/plans", {
      method: "POST",
      body: { steps: [MSG] },
    });
    expect(created.status).toBe(201);
    const plan = await json(created);
    expect(plan.source).toBe("app");
    // Proponer no manda nada.
    expect(w.sent).toEqual([]);
    const timer = setTimeout(() => void w.run(), 30);
    const approved = await f.call(`/v1/plans/${plan.id}/approve`, {
      method: "POST",
    });
    clearTimeout(timer);
    expect(approved.status).toBe(200);
    const steps = ((await json(approved)).plan as { steps: Step[] }).steps;
    expect(steps).toEqual([
      expect.objectContaining({
        kind: "message",
        state: "done",
        result: "💬 Le escribí a *Ana López*: «Hola Ana, ¿te queda a las 5?»",
      }),
    ]);
    expect(w.sent).toEqual([
      { phone: ana.phone, text: "Hola Ana, ¿te queda a las 5?" },
    ]);
    expect(w.patient.sendTemplate).not.toHaveBeenCalled();
    // El api no escribió cobros en ningún momento.
    expect(f.writes).toEqual([]);
  });

  it("ventana cerrada al proponer: 422 y no queda plan", async () => {
    for (const window of [
      inbox(),
      inbox(new Date(NOW.getTime() - 24 * 3_600_000)),
    ]) {
      const f = await fixture({ window });
      const res = await f.call("/v1/plans", {
        method: "POST",
        body: { steps: [MSG] },
      });
      expect(res.status).toBe(422);
      expect((await json(res)).error).toEqual({
        code: "unprocessable",
        message:
          "Paso 1: la ventana de 24 h de WhatsApp con *Ana López* está cerrada: solo se le puede escribir si te escribió en las últimas 24 horas.",
      });
      expect(f.assistant.plans).toEqual([]);
      expect(f.events.events).toEqual([]);
    }
  });

  it("la ventana se cierra entre proponer y aprobar: el paso falla y no se envía nada", async () => {
    const window = inbox(new Date(NOW.getTime() - 3_600_000));
    const f = await fixture({ window, wait: 2000 });
    const w = worker(f, window);
    const plan = await json(
      await f.call("/v1/plans", { method: "POST", body: { steps: [MSG] } }),
    );
    // Ya no hay mensaje del paciente en las últimas 24 h (p. ej. expiró).
    window.get("biz-1")?.delete(ana.phone);
    const timer = setTimeout(() => void w.run(), 30);
    const approved = await f.call(`/v1/plans/${plan.id}/approve`, {
      method: "POST",
    });
    clearTimeout(timer);
    const steps = ((await json(approved)).plan as { steps: Step[] }).steps;
    expect(steps).toEqual([
      expect.objectContaining({
        kind: "message",
        state: "failed",
        result:
          "⚠️ No le escribí a *Ana López*: la ventana de 24 h de WhatsApp con *Ana López* está cerrada: solo se le puede escribir si te escribió en las últimas 24 horas.",
      }),
    ]);
    expect(w.sent).toEqual([]);
    expect(w.patient.send).not.toHaveBeenCalled();
    expect(w.patient.sendTemplate).not.toHaveBeenCalled();
  });

  it("BAJA entre proponer y aprobar: el paso falla y no se envía nada", async () => {
    const window = inbox(new Date(NOW.getTime() - 3_600_000));
    const f = await fixture({ window, wait: 2000 });
    const w = worker(f, window);
    const plan = await json(
      await f.call("/v1/plans", { method: "POST", body: { steps: [MSG] } }),
    );
    await f.store.optOut(ana.phone, NOW);
    const timer = setTimeout(() => void w.run(), 30);
    const approved = await f.call(`/v1/plans/${plan.id}/approve`, {
      method: "POST",
    });
    clearTimeout(timer);
    const steps = ((await json(approved)).plan as { steps: Step[] }).steps;
    expect(steps[0]).toMatchObject({
      state: "failed",
      result: expect.stringContaining("pidió BAJA"),
    });
    expect(w.sent).toEqual([]);
  });
});

describe("/v1/charges y /v1/agenda", () => {
  const charges = () => [
    draft("a000000000000001", "2026-12-15T10:00:00-06:00"),
    draft("a000000000000002", "2026-12-14T09:00:00-06:00", {
      status: "verified",
      verifiedAt: NOW.toISOString(),
    }),
    draft("a000000000000003", "2026-12-14T12:00:00-06:00"),
  ];

  it("lista con filtros y cursor sin teléfonos completos", async () => {
    const { call } = await fixture({ charges: charges() });
    const res = await call("/v1/charges?limit=2");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(JSON.stringify(body)).not.toContain("5512345678");
    expect((body.items as { id: string }[]).map((c) => c.id)).toEqual([
      "a000000000000001",
      "a000000000000003",
    ]);
    const next = await json(
      await call(`/v1/charges?limit=2&cursor=${body.nextCursor}`),
    );
    expect(next).toEqual({
      items: [
        expect.objectContaining({
          id: "a000000000000002",
          verifiedAt: NOW.toISOString(),
          patient: expect.objectContaining({ phoneLast4: "5678" }),
        }),
      ],
      nextCursor: null,
    });
    const verified = await json(
      await call("/v1/charges?status=verified&from=2026-12-14&to=2026-12-14"),
    );
    expect((verified.items as unknown[]).length).toBe(1);
    for (const q of [
      "status=nope",
      "from=2026-13-01",
      "from=2026-12-15&to=2026-12-14",
      "limit=0",
      "cursor=nope",
    ])
      expect((await call(`/v1/charges?${q}`)).status).toBe(400);
    // Aislamiento: otro consultorio ve solo lo suyo.
    const other = await json(await call("/v1/charges", { token: OTHER }));
    expect((other.items as { id: string }[]).map((c) => c.id)).toEqual([
      "b000000000000001",
    ]);
  });

  it("detalle y cancelación: el worker la ejecuta; 409 si ya se envió", async () => {
    const { call, events, store, requests, writes } = await fixture({
      charges: charges(),
      wait: 2000,
    });
    const detail = await json(await call("/v1/charges/a000000000000003"));
    expect(detail.patient).toEqual({
      id: PUBLIC_ID,
      alias: "Ana López",
      phoneLast4: "5678",
    });
    expect((await call("/v1/charges/ffffffffffffffff")).status).toBe(404);
    expect(
      (await call("/v1/charges/a000000000000003", { token: OTHER })).status,
    ).toBe(404);
    // El worker (otro proceso) atiende la cola mientras el api espera.
    const worker = setInterval(() => {
      void runChargeRequests({
        requests,
        store,
        events,
        businessId: "biz-1",
        now: () => NOW,
      });
    }, 10);
    const cancelled = await call("/v1/charges/a000000000000003/cancel", {
      method: "POST",
    });
    clearInterval(worker);
    expect(cancelled.status).toBe(200);
    expect(await json(cancelled)).toMatchObject({
      id: "a000000000000003",
      status: "cancelled",
      attendance: "cancelled",
    });
    expect(events.events).toEqual([
      expect.objectContaining({
        type: "charge.updated",
        data: { chargeId: "a000000000000003", status: "cancelled" },
      }),
    ]);
    const paid = await call("/v1/charges/a000000000000002/cancel", {
      method: "POST",
    });
    expect(paid.status).toBe(409);
    expect(
      (await call("/v1/charges/ffffffffffffffff/cancel", { method: "POST" }))
        .status,
    ).toBe(404);
    expect(writes).toEqual([]);
  });

  it("cancelar sin worker responde 202 con el estado actual", async () => {
    const { call, store } = await fixture({ charges: charges() });
    const res = await call("/v1/charges/a000000000000001/cancel", {
      method: "POST",
    });
    expect(res.status).toBe(202);
    expect(await json(res)).toMatchObject({ status: "draft" });
    expect(store.charges[0]?.status).toBe("draft");
  });

  it("el store de cobros del api es de solo lectura", async () => {
    const ro = readOnlyPayments(memoryPayments([ana], charges()));
    expect(await ro.get("a000000000000001")).toMatchObject({ status: "draft" });
    expect(() => ro.cancel("a000000000000001", "op-1")).toThrow(/read-only/);
    expect(() => ro.draft(charges()[0] as Charge)).toThrow(/read-only/);
    expect(() => ro.approve("a000000000000001", "op-1", NOW)).toThrow(
      /read-only/,
    );
    // Recursos (/v1/patients): además solo puede dar de alta pacientes.
    const patients = readOnlyPayments(memoryPayments([ana], charges()), [
      "savePatient",
    ]);
    await patients.savePatient(
      { ...ana, phone: "5544445555", alias: "Beto" },
      "op-1",
      NOW,
    );
    expect(() => patients.cancel("a000000000000001", "op-1")).toThrow(
      /read-only/,
    );
  });

  it("agenda del día en orden de hora", async () => {
    const { call } = await fixture({ charges: charges() });
    const res = await call("/v1/agenda?day=2026-12-14");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.day).toBe("2026-12-14");
    expect((body.items as { id: string }[]).map((c) => c.id)).toEqual([
      "a000000000000002",
      "a000000000000003",
    ]);
    expect((await call("/v1/agenda")).status).toBe(400);
    expect((await call("/v1/agenda?day=2026-02-30")).status).toBe(400);
  });
});
