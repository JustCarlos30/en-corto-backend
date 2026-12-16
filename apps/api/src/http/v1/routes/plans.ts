// /v1 · Planes del asistente: ver, proponer, aprobar y rechazar.
// Contrato: docs/api/openapi.yaml. Aprobar reclama con `claimPlanSteps` y el
// worker ejecuta con `runPlanSteps`, el mismo código del `Sí` de WhatsApp.
// `POST /plans` valida cada paso con `parseOperation` y la misma lista
// permitida que `planFromMessage` (`buildPlanSteps`). Reglas en
// packages/application/src/use-cases/app-plans.ts; aquí solo HTTP.
import {
  type AppPlanStatus,
  type AssistantStore,
  approveAppPlan,
  decodePlanCursor,
  type EventOutbox,
  getAppPlan,
  listAppPlans,
  type PatientWindow,
  type PaymentStore,
  type PlanRecord,
  planCharges,
  proposeAppPlan,
  rejectAppPlan,
  toAppPlan,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, page, pageLimit, readJson, send, throttle } from "../http.js";
import { operation, type V1Context, type V1Operation } from "../types.js";

/** Deps de este recurso (`deps.v1.plans`). */
export type PlansDeps = {
  /** Stores del consultorio (`mongo.forBusiness(businessId)`). */
  open(businessId: string): Promise<{
    assistant: AssistantStore;
    store: PaymentStore;
  }>;
  /** Outbox de eventos: `plan.created` al proponer, `plan.updated` al decidir. */
  events?: EventOutbox;
  /**
   * La operadora tiene un calendario conectado que acepta citas. Sin esto,
   * los pasos `Evento` se rechazan (como en el asistente sin calendario).
   */
  calendar?(businessId: string, operatorId: string): Promise<boolean>;
  /**
   * Ventana de WhatsApp con los pacientes del consultorio (último mensaje
   * entrante). Sin esto, los pasos `Mensaje` se rechazan con 422: los
   * mensajes a pacientes no están activados.
   */
  messages?(businessId: string): Promise<PatientWindow>;
  /**
   * Cuánto espera `approve` a que el worker ejecute los pasos antes de
   * responder (ms, por omisión 4000). Lo que no alcance sale `pending`.
   */
  approvalWaitMs?: number;
  /** Intervalo del sondeo de esa espera (ms, por omisión 250). */
  approvalPollMs?: number;
  /** Para pruebas: id del plan nuevo. */
  id?: () => string;
};

const STATUSES: readonly AppPlanStatus[] = [
  "pending",
  "done",
  "rejected",
  "expired",
];

const stores = (ctx: V1Context<"operator">) =>
  need(ctx.deps.plans).open(ctx.caller.businessId);

const scoped = async (ctx: V1Context<"operator">) => {
  const events = need(ctx.deps.plans).events;
  const { assistant, store } = await stores(ctx);
  return {
    assistant,
    store,
    operatorId: ctx.caller.operatorId,
    businessId: ctx.caller.businessId,
    ...(events ? { events } : {}),
    now: ctx.clock.date(),
  };
};

/**
 * D37: el plan con el estado ACTUAL de los cobros de sus pasos (leído del
 * cobro, sin escribir en el plan).
 */
const currentPlan = async (store: PaymentStore, plan: PlanRecord, now: Date) =>
  toAppPlan(plan, now, await planCharges(store, [plan]));

// GET /v1/plans
const listPlans = operation<"operator">({
  operationId: "listPlans",
  method: "GET",
  path: "/plans",
  auth: "operator",
  handler: async (ctx) => {
    const status = ctx.query.get("status");
    if (status !== null && !STATUSES.includes(status as AppPlanStatus))
      throw new V1Error("bad_request", "status inválido.");
    const cursor = ctx.query.get("cursor");
    const before = cursor ? decodePlanCursor(cursor) : undefined;
    if (before === null) throw new V1Error("bad_request", "cursor inválido.");
    const limit = pageLimit(ctx.query);
    const result = await listAppPlans({
      ...(await scoped(ctx)),
      ...(status ? { status: status as AppPlanStatus } : {}),
      ...(before ? { before } : {}),
      limit,
    });
    send(ctx, 200, page(result.items, result.nextCursor));
  },
});

// GET /v1/plans/{id}
const getPlan = operation<"operator">({
  operationId: "getPlan",
  method: "GET",
  path: "/plans/{id}",
  auth: "operator",
  handler: async (ctx) => {
    const d = await scoped(ctx);
    const plan = await getAppPlan({ ...d, planId: ctx.params.id ?? "" });
    if (!plan) throw new V1Error("not_found", "Ese plan no existe.");
    send(ctx, 200, await currentPlan(d.store, plan, d.now));
  },
});

/** Cuerpo de POST /plans: `{ steps: string[] }` (1 a 20, máx. 300 c/u). */
function parseSteps(body: Record<string, unknown>): string[] {
  const keys = Object.keys(body);
  if (keys.some((k) => k !== "steps"))
    throw new V1Error("bad_request", "Solo se acepta steps.");
  const steps = body.steps;
  if (
    !Array.isArray(steps) ||
    steps.length < 1 ||
    steps.length > 20 ||
    steps.some((s) => typeof s !== "string" || s.length > 300)
  )
    throw new V1Error(
      "bad_request",
      "steps: de 1 a 20 textos de hasta 300 caracteres.",
    );
  return steps as string[];
}

// POST /v1/plans
const createPlan = operation<"operator">({
  operationId: "createPlan",
  method: "POST",
  path: "/plans",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.plans);
    await throttle(ctx, "plans.create", ctx.caller.operatorId);
    const steps = parseSteps(await readJson(ctx));
    const { assistant, store } = await stores(ctx);
    const calendar =
      (await deps
        .calendar?.(ctx.caller.businessId, ctx.caller.operatorId)
        .catch(() => false)) ?? false;
    const messages = await deps
      .messages?.(ctx.caller.businessId)
      .catch(() => undefined);
    const result = await proposeAppPlan({
      assistant,
      store,
      ...(deps.events ? { events: deps.events } : {}),
      businessId: ctx.caller.businessId,
      operatorId: ctx.caller.operatorId,
      steps,
      calendar,
      ...(messages ? { messages } : {}),
      now: () => ctx.clock.date(),
      ...(deps.id ? { id: deps.id } : {}),
    });
    if (result.kind === "invalid")
      throw new V1Error("unprocessable", result.message);
    send(ctx, 201, result.plan);
  },
});

/** Cuerpo opcional de approve: sin cuerpo (o `{}`) = todos los pasos. */
async function readSelection(
  ctx: V1Context<"operator">,
): Promise<number[] | "all"> {
  const length = ctx.req.headers["content-length"];
  const empty =
    !ctx.req.headers["transfer-encoding"] &&
    (length === undefined || length === "0") &&
    !ctx.req.headers["content-type"];
  if (empty) return "all";
  const body = await readJson(ctx);
  if (Object.keys(body).some((k) => k !== "steps"))
    throw new V1Error("bad_request", "Solo se acepta steps.");
  if (body.steps === undefined) return "all";
  const steps = body.steps;
  if (
    !Array.isArray(steps) ||
    steps.length === 0 ||
    steps.length > 20 ||
    steps.some((n) => !Number.isSafeInteger(n) || (n as number) < 1)
  )
    throw new V1Error("bad_request", "steps: números de paso desde 1.");
  return [...new Set(steps as number[])];
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Espera breve a que el worker ejecute los pasos en cola para que la app vea
 * el resultado en la misma respuesta. Si tarda más, los pasos salen `pending`
 * y la app los ve después con GET /plans/{id}.
 */
async function settle(
  ctx: V1Context<"operator">,
  assistant: AssistantStore,
  plan: PlanRecord,
): Promise<PlanRecord> {
  const deps = need(ctx.deps.plans);
  const wait = deps.approvalWaitMs ?? 4000;
  const poll = Math.max(10, deps.approvalPollMs ?? 250);
  const started = Date.now();
  let current = plan;
  const ran = (p: PlanRecord) =>
    p.queued.length === 0 &&
    p.approved.every((n) => p.results.some((r) => r.n === n));
  while (!ran(current) && Date.now() - started < wait) {
    await sleep(poll);
    current = (await assistant.getPlan(plan.id)) ?? current;
  }
  return current;
}

// POST /v1/plans/{id}/approve
const approvePlan = operation<"operator">({
  operationId: "approvePlan",
  method: "POST",
  path: "/plans/{id}/approve",
  auth: "operator",
  handler: async (ctx) => {
    const selection = await readSelection(ctx);
    const d = await scoped(ctx);
    const result = await approveAppPlan({
      ...d,
      planId: ctx.params.id ?? "",
      selection,
    });
    if (result.kind === "not_found")
      throw new V1Error("not_found", "Ese plan no existe.");
    if (result.kind === "conflict")
      throw new V1Error("conflict", result.message);
    const plan = await settle(ctx, d.assistant, result.plan);
    send(ctx, 200, {
      plan: await currentPlan(d.store, plan, ctx.clock.date()),
    });
  },
});

// POST /v1/plans/{id}/reject
const rejectPlan = operation<"operator">({
  operationId: "rejectPlan",
  method: "POST",
  path: "/plans/{id}/reject",
  auth: "operator",
  handler: async (ctx) => {
    const result = await rejectAppPlan({
      ...(await scoped(ctx)),
      planId: ctx.params.id ?? "",
    });
    if (result.kind === "not_found")
      throw new V1Error("not_found", "Ese plan no existe.");
    if (result.kind === "conflict")
      throw new V1Error("conflict", result.message);
    send(ctx, 204);
  },
});

export const plansOperations: V1Operation[] = [
  listPlans,
  getPlan,
  createPlan,
  approvePlan,
  rejectPlan,
];
