import { describe, expect, it, vi } from "vitest";
import {
  appPlanStatus,
  approveAppPlan,
  type ChatTask,
  chargeNewDraftId,
  executeAssistantOperation,
  listAppPlans,
  memoryAssistantStore,
  memoryEventOutbox,
  memoryPayments,
  type PaymentGateway,
  type Planner,
  planFromMessage,
  planStatus,
  proposeAppPlan,
  publishExpiredPlans,
  publishLatestPlanUpdated,
  rejectAppPlan,
  runQueuedPlan,
  toAppPlan,
} from "./index.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const ana = {
  alias: "Ana López",
  phone: "5512345678",
  consent: true,
  reminders: true,
};
const COBRO = "Cobrar Ana López | 650 | 2026-12-15T10:00:00-06:00 | Consulta";

function setup(now = NOW) {
  const assistant = memoryAssistantStore();
  const store = memoryPayments([ana]);
  const events = memoryEventOutbox();
  let n = 0;
  const propose = (steps: string[], extra: { calendar?: boolean } = {}) =>
    proposeAppPlan({
      assistant,
      store,
      events,
      businessId: "biz-1",
      operatorId: "op-1",
      steps,
      calendar: extra.calendar ?? false,
      now: () => now,
      id: () => `plan${++n}`.padEnd(16, "0"),
    });
  return { assistant, store, events, propose };
}

const gateway: PaymentGateway = {
  create: vi.fn(async () => ({
    status: "accepted" as const,
    transactionId: "tx-1",
    codiId: "codi-1",
  })),
  get: async () => null,
};

describe("POST /v1/plans: proponer sin ejecutar", () => {
  it("valida con parseOperation, no escribe cobros y publica plan.created", async () => {
    const { propose, store, events, assistant } = setup();
    const result = await propose([
      COBRO,
      "Recuerda Ana López | prefiere tardes",
    ]);
    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    expect(result.plan).toMatchObject({
      status: "pending",
      source: "app",
      expiresAt: "2026-12-14T18:10:00.000Z",
    });
    expect(result.plan.steps.map((s) => [s.n, s.kind, s.state])).toEqual([
      [1, "chargeNew", "pending"],
      [2, "remember", "pending"],
    ]);
    // Proponer no escribe cobros: el borrador lo crea el worker al ejecutar.
    expect(store.charges).toEqual([]);
    expect(gateway.create).not.toHaveBeenCalled();
    expect(events.events).toEqual([
      expect.objectContaining({
        type: "plan.created",
        businessId: "biz-1",
        operatorId: "op-1",
        data: {
          planId: result.plan.id,
          steps: 2,
          expiresAt: result.plan.expiresAt,
        },
      }),
    ]);
    expect(await assistant.pendingPlan("op-1", NOW)).toHaveLength(2);
  });

  it("rechaza con 422 cualquier paso inválido o fuera de la lista permitida", async () => {
    const { propose, assistant, events } = setup();
    for (const [steps, message] of [
      [[COBRO, "Aprobar todo"], "Paso 2"],
      [["Cancelar abcdef0123456789"], "Paso 1"],
      [["Conectar calendario"], "no es un paso del plan"],
      [["Recordar abcdef0123456789 | 2026-12-01T10:00:00-06:00"], "ya pasó"],
      [
        ["Evento Ana | 2026-12-15T10:00:00-06:00 | 2026-12-15T11:00:00-06:00"],
        "calendario",
      ],
      [
        [
          "Paciente Luis | 5511111111 | si",
          "Paciente Luis Peña | 5511111111 | si",
        ],
        "repetido",
      ],
      [["Cobrar Nadie | 100 | 2026-12-15T10:00:00-06:00 | Consulta"], "Nadie"],
    ] as const) {
      const result = await propose([...steps]);
      expect(result).toMatchObject({ kind: "invalid" });
      if (result.kind === "invalid") expect(result.message).toContain(message);
    }
    expect(assistant.plans).toEqual([]);
    expect(events.events).toEqual([]);
  });

  it("acepta Evento con calendario y guarda lo que faltó para cobrar", async () => {
    const { propose } = setup();
    const result = await propose(
      [
        COBRO,
        "Cobrar Nadie | 100 | 2026-12-15T10:00:00-06:00 | Consulta",
        "Evento Ana | 2026-12-15T10:00:00-06:00 | 2026-12-15T11:00:00-06:00",
      ],
      { calendar: true },
    );
    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    expect(result.plan.steps.map((s) => s.kind)).toEqual([
      "chargeNew",
      "event",
    ]);
    expect(result.plan.missing).toEqual([
      { query: "Nadie", reason: expect.stringContaining("no está registrado") },
    ]);
  });
});

describe("aprobar y rechazar por id", () => {
  it("solo el plan vigente más reciente; el anterior y uno vencido dan 409", async () => {
    const { propose, assistant } = setup();
    const first = await propose([COBRO]);
    const second = await propose(["Recuerda Ana | tardes"]);
    if (first.kind !== "created" || second.kind !== "created")
      throw new Error();
    const d = { assistant, operatorId: "op-1", now: NOW };
    expect(
      await approveAppPlan({ ...d, planId: first.plan.id, selection: "all" }),
    ).toMatchObject({ kind: "conflict" });
    expect(
      await approveAppPlan({
        ...d,
        now: new Date(NOW.getTime() + 600_001),
        planId: second.plan.id,
        selection: "all",
      }),
    ).toMatchObject({ kind: "conflict" });
    // Otra operadora del consultorio no lo ve.
    expect(
      await approveAppPlan({
        ...d,
        operatorId: "op-2",
        planId: second.plan.id,
        selection: "all",
      }),
    ).toEqual({ kind: "not_found" });
    expect(
      await approveAppPlan({ ...d, planId: "nope", selection: "all" }),
    ).toEqual({ kind: "not_found" });
    const stored = await assistant.getPlan(first.plan.id);
    if (!stored) throw new Error();
    expect(planStatus(stored, NOW)).toBe("expired");
  });

  it("el toque reclama una vez, queda en cola y el worker ejecuta como el Sí", async () => {
    const { propose, assistant, store, events } = setup();
    const created = await propose([COBRO, "Recuerda Ana | tardes"]);
    if (created.kind !== "created") throw new Error();
    const d = { assistant, operatorId: "op-1", now: NOW };
    const approved = await approveAppPlan({
      ...d,
      planId: created.plan.id,
      selection: [1],
    });
    expect(approved.kind).toBe("ok");
    if (approved.kind !== "ok") return;
    expect(planStatus(approved.plan, NOW)).toBe("partially_approved");
    // Queda el paso 2 por aprobar: para la app sigue pendiente.
    expect(appPlanStatus(approved.plan, NOW)).toBe("pending");
    expect(toAppPlan(approved.plan, NOW).steps.map((s) => s.state)).toEqual([
      "pending",
      "pending",
    ]);
    // Un segundo toque sobre el mismo paso no lo repite.
    expect(
      await approveAppPlan({ ...d, planId: created.plan.id, selection: [1] }),
    ).toMatchObject({ kind: "conflict" });

    const after = vi.fn(async () => {});
    const ran = await runQueuedPlan({
      store,
      assistant,
      gateway,
      now: () => NOW,
      simulated: false,
      hasOperator: (id) => id === "op-1",
      after,
    });
    expect(ran).toBe(true);
    expect(gateway.create).toHaveBeenCalledTimes(1);
    expect(store.charges[0]?.status).toBe("pending");
    expect(after).toHaveBeenCalledWith(
      [expect.objectContaining({ n: 1, kind: "chargeNew" })],
      expect.stringContaining(`app-approve:${created.plan.id}`),
    );
    // El borrador lo creó el worker con el id que espera `chargeNewDraftId`.
    expect(store.charges[0]?.id).toBe(
      chargeNewDraftId(`app-approve:${created.plan.id}:1`, 1),
    );
    const plan = await assistant.getPlan(created.plan.id);
    if (!plan) throw new Error();
    expect(toAppPlan(plan, NOW).steps[0]).toMatchObject({
      state: "done",
      result: expect.stringContaining("CoDi"),
    });
    // Nada más en cola.
    expect(
      await runQueuedPlan({
        store,
        assistant,
        gateway,
        now: () => NOW,
        simulated: false,
        hasOperator: () => true,
      }),
    ).toBe(false);
    // Rechazar lo que queda: el 2 se salta y el plan queda aprobado en parte.
    expect(
      await rejectAppPlan({ ...d, planId: created.plan.id }),
    ).toMatchObject({ kind: "ok" });
    const final = await assistant.getPlan(created.plan.id);
    if (!final) throw new Error();
    expect(planStatus(final, NOW)).toBe("partially_approved");
    expect(appPlanStatus(final, NOW)).toBe("done");
    expect(toAppPlan(final, NOW).steps.map((s) => s.state)).toEqual([
      "done",
      "skipped",
    ]);
    expect(events.events.map((e) => e.type)).toEqual(["plan.created"]);
  });

  it("una operadora dada de baja antes de ejecutar: el paso queda fallido", async () => {
    const { propose, assistant, store } = setup();
    const created = await propose([COBRO]);
    if (created.kind !== "created") throw new Error();
    await approveAppPlan({
      assistant,
      operatorId: "op-1",
      now: NOW,
      planId: created.plan.id,
      selection: "all",
    });
    await runQueuedPlan({
      store,
      assistant,
      gateway: { create: vi.fn(), get: async () => null },
      now: () => NOW,
      simulated: false,
      hasOperator: () => false,
    });
    const plan = await assistant.getPlan(created.plan.id);
    expect(plan?.results).toEqual([
      expect.objectContaining({ n: 1, state: "failed" }),
    ]);
    // Sin acceso no se crea ni el borrador.
    expect(store.charges).toEqual([]);
  });

  it("rechazar: 409 si ya no está pendiente; lista por estado con cursor", async () => {
    const { propose, assistant } = setup();
    const a = await propose(["Recuerda Ana | tardes"]);
    if (a.kind !== "created") throw new Error();
    const d = { assistant, operatorId: "op-1", now: NOW };
    expect(await rejectAppPlan({ ...d, planId: a.plan.id })).toMatchObject({
      kind: "ok",
    });
    expect(await rejectAppPlan({ ...d, planId: a.plan.id })).toMatchObject({
      kind: "conflict",
    });
    const later = new Date(NOW.getTime() + 1000);
    const b = await setupPropose(assistant, later);
    expect(b.kind).toBe("created");
    const rejected = await listAppPlans({ ...d, status: "rejected", limit: 5 });
    expect(rejected.items.map((p) => p.id)).toEqual([a.plan.id]);
    const firstPage = await listAppPlans({ ...d, limit: 1 });
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.nextCursor).not.toBeNull();
  });
});

async function setupPropose(
  assistant: ReturnType<typeof memoryAssistantStore>,
  now: Date,
) {
  return proposeAppPlan({
    assistant,
    store: memoryPayments([ana]),
    businessId: "biz-1",
    operatorId: "op-1",
    steps: ["Recuerda Ana | mañanas"],
    calendar: false,
    now: () => now,
  });
}

describe("WhatsApp sigue igual con planes con identidad", () => {
  const task = (id: string) =>
    ({ id, operatorId: "op-1", grantId: "g-1" }) as ChatTask;
  const planner =
    (steps: string[]): Planner =>
    async () => ({ reply: "Listo", steps });

  it("Sí, Aprobar 1,3 y No actúan sobre el plan pendiente más reciente", async () => {
    const assistant = memoryAssistantStore();
    const store = memoryPayments([ana]);
    const base = {
      store,
      assistant,
      gateway,
      allowed: async () => true,
      now: () => NOW,
      simulated: false,
    };
    const out = await planFromMessage({
      ...base,
      task: task("t1"),
      planner: planner([
        "Recuerda Ana | tardes",
        "Recuerda Luis | mañanas",
        "Recuerda Eva | lunes",
      ]),
      text: "recuerda esto",
      origin: "text",
    });
    expect(out).toContain("1️⃣ 🧠 Recordar: Ana, tardes");
    expect(out).not.toContain("¿Lo hago?");
    const [saved] = assistant.plans;
    expect(saved?.source).toBe("assistant");
    const reply = await executeAssistantOperation({
      ...base,
      task: task("t2"),
      operation: { kind: "approvePlan", items: [1, 3] },
    });
    expect(reply).toContain("Ana");
    expect(reply).toContain("Eva");
    const plan = await assistant.getPlan(saved?.id ?? "");
    expect(plan?.approved).toEqual([1, 3]);
    expect(plan?.results.map((r) => r.n)).toEqual([1, 3]);
    expect(
      await executeAssistantOperation({
        ...base,
        task: task("t3"),
        operation: { kind: "discardPlan" },
      }),
    ).toContain("no envié nada");
    const final = await assistant.getPlan(saved?.id ?? "");
    if (!final) throw new Error();
    expect(toAppPlan(final, NOW).steps.map((s) => s.state)).toEqual([
      "done",
      "skipped",
      "done",
    ]);
  });

  it("«Mover la cita» del paciente vale 2 h y se aprueba por id", async () => {
    const assistant = memoryAssistantStore();
    await assistant.savePlan({
      id: "abc-move",
      operatorId: "op-1",
      createdAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 2 * 3_600_000).toISOString(),
      source: "patient",
      steps: [
        {
          n: 1,
          kind: "move",
          chargeId: "abcdef0123456789",
          at: "2026-12-16T10:00:00-06:00",
          summary: "Mover la cita",
        },
      ],
    });
    const later = new Date(NOW.getTime() + 90 * 60_000);
    const plan = await assistant.getPlan("abc-move");
    if (!plan) throw new Error();
    expect(toAppPlan(plan, later)).toMatchObject({
      status: "pending",
      source: "patient",
    });
    expect(
      await approveAppPlan({
        assistant,
        operatorId: "op-1",
        now: new Date(NOW.getTime() + 2 * 3_600_000 + 1),
        planId: "abc-move",
        selection: "all",
      }),
    ).toMatchObject({ kind: "conflict" });
    expect(
      await approveAppPlan({
        assistant,
        operatorId: "op-1",
        now: later,
        planId: "abc-move",
        selection: "all",
      }),
    ).toMatchObject({ kind: "ok" });
  });
});

describe("plan.updated: la app ve aprobar, rechazar y vencer sin recargar", () => {
  const updates = (events: ReturnType<typeof memoryEventOutbox>) =>
    events.events
      .filter((e) => e.type === "plan.updated")
      .map((e) => ({ operatorId: e.operatorId, ...e.data }));

  it("aprobar (api), ejecutar (worker) y rechazar publican plan.updated", async () => {
    const { propose, assistant, store, events } = setup();
    const created = await propose([COBRO, "Recuerda Ana López | tardes"]);
    if (created.kind !== "created") throw new Error();
    const d = {
      assistant,
      operatorId: "op-1",
      now: NOW,
      events,
      businessId: "biz-1",
    };
    await approveAppPlan({ ...d, planId: created.plan.id, selection: [1] });
    expect(updates(events)).toEqual([
      { operatorId: "op-1", planId: created.plan.id, status: "pending" },
    ]);
    await runQueuedPlan({
      store,
      assistant,
      gateway,
      now: () => NOW,
      simulated: false,
      hasOperator: () => true,
      events,
      businessId: "biz-1",
    });
    expect(updates(events)).toHaveLength(2);
    await rejectAppPlan({ ...d, planId: created.plan.id });
    expect(updates(events).at(-1)).toEqual({
      operatorId: "op-1",
      planId: created.plan.id,
      status: "done",
    });
  });

  it("un plan vencido sin respuesta se avisa una sola vez", async () => {
    const { propose, assistant, events } = setup();
    const created = await propose([COBRO]);
    if (created.kind !== "created") throw new Error();
    const later = new Date(NOW.getTime() + 11 * 60_000);
    const publish = () =>
      publishExpiredPlans({
        assistant,
        events,
        businessId: "biz-1",
        now: () => later,
      });
    // Antes de vencer no hay nada que avisar.
    expect(
      await publishExpiredPlans({
        assistant,
        events,
        businessId: "biz-1",
        now: () => NOW,
      }),
    ).toBe(0);
    expect(await publish()).toBe(1);
    expect(await publish()).toBe(0);
    expect(updates(events)).toEqual([
      { operatorId: "op-1", planId: created.plan.id, status: "expired" },
    ]);
  });

  it("«No» por WhatsApp avisa el plan más reciente", async () => {
    const { propose, assistant, events, store } = setup();
    const created = await propose([COBRO]);
    if (created.kind !== "created") throw new Error();
    const task: ChatTask = {
      id: "t-no",
      operatorId: "op-1",
      command: "operacion",
      grantId: "g-1",
    };
    await executeAssistantOperation({
      operation: { kind: "discardPlan" },
      task,
      store,
      assistant,
      gateway,
      allowed: async () => true,
      now: () => NOW,
      simulated: false,
      planChanged: () =>
        publishLatestPlanUpdated({
          assistant,
          events,
          businessId: "biz-1",
          operatorId: "op-1",
          now: NOW,
        }),
    });
    expect(updates(events)).toEqual([
      { operatorId: "op-1", planId: created.plan.id, status: "rejected" },
    ]);
  });
});

describe("carriles: el «Mover cita» de un paciente no reemplaza el plan de la operadora", () => {
  const move = (id: string, chargeId: string, at: Date) => ({
    id,
    operatorId: "op-1",
    createdAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + 2 * 3_600_000).toISOString(),
    source: "patient" as const,
    steps: [
      {
        n: 1,
        kind: "move" as const,
        chargeId,
        at: "2026-12-16T10:00:00-06:00",
        summary: "Mover la cita",
      },
    ],
  });
  const later = (ms: number) => new Date(NOW.getTime() + ms);

  it("ambos quedan pendientes y cada uno se aprueba por id", async () => {
    const { propose, assistant } = setup();
    const mine = await propose([COBRO]);
    if (mine.kind !== "created") throw new Error();
    await assistant.savePlan(move("move-a", "charge-a", later(1_000)));
    await assistant.savePlan(move("move-b", "charge-b", later(2_000)));
    const now = later(3_000);
    const d = { assistant, operatorId: "op-1", now };
    for (const id of [mine.plan.id, "move-a", "move-b"]) {
      const plan = await assistant.getPlan(id);
      if (!plan) throw new Error(id);
      expect(appPlanStatus(plan, now)).toBe("pending");
    }
    expect(
      await approveAppPlan({ ...d, planId: "move-a", selection: "all" }),
    ).toMatchObject({ kind: "ok" });
    expect(
      await approveAppPlan({ ...d, planId: mine.plan.id, selection: "all" }),
    ).toMatchObject({ kind: "ok" });
    expect(await rejectAppPlan({ ...d, planId: "move-b" })).toMatchObject({
      kind: "ok",
    });
    // Ya decididos: otra vez da 409.
    expect(
      await approveAppPlan({ ...d, planId: "move-a", selection: "all" }),
    ).toMatchObject({ kind: "conflict" });
  });

  it("un plan nuevo de la operadora tampoco tira el «Mover cita» pendiente", async () => {
    const { propose, assistant } = setup(later(2_000));
    await assistant.savePlan(move("move-a", "charge-a", NOW));
    const first = await propose([COBRO]);
    const second = await propose(["Recuerda Ana | tardes"]);
    if (first.kind !== "created" || second.kind !== "created")
      throw new Error();
    const now = later(3_000);
    const status = async (id: string) => {
      const plan = await assistant.getPlan(id);
      if (!plan) throw new Error(id);
      return appPlanStatus(plan, now);
    };
    expect(await status("move-a")).toBe("pending");
    // Dentro del carril de la operadora, el nuevo sigue reemplazando al viejo.
    expect(await status(first.plan.id)).toBe("expired");
    expect(await status(second.plan.id)).toBe("pending");
  });

  it("dos pedidos del mismo cobro: el nuevo reemplaza al anterior", async () => {
    const assistant = memoryAssistantStore();
    await assistant.savePlan(move("move-1", "charge-a", NOW));
    await assistant.savePlan(move("move-2", "charge-a", later(1_000)));
    const now = later(2_000);
    expect(
      await approveAppPlan({
        assistant,
        operatorId: "op-1",
        now,
        planId: "move-1",
        selection: "all",
      }),
    ).toMatchObject({ kind: "conflict" });
    expect(
      await approveAppPlan({
        assistant,
        operatorId: "op-1",
        now,
        planId: "move-2",
        selection: "all",
      }),
    ).toMatchObject({ kind: "ok" });
  });

  it("el «Sí» de WhatsApp sin id sigue yendo al plan vigente más reciente", async () => {
    const { propose, assistant } = setup();
    const mine = await propose([COBRO]);
    if (mine.kind !== "created") throw new Error();
    await assistant.savePlan(move("move-a", "charge-a", later(1_000)));
    const now = later(2_000);
    const claimed = await assistant.claimPlanSteps("op-1", "all", now);
    expect(claimed).toEqual([expect.objectContaining({ kind: "move" })]);
    expect(await assistant.claimPlanSteps("op-1", "all", now)).toEqual([]);
    const plan = await assistant.getPlan(mine.plan.id);
    if (!plan) throw new Error();
    expect(appPlanStatus(plan, now)).toBe("pending");
  });
});
