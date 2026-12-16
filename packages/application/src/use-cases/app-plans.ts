// Planes desde la app y el dashboard (API v1): ver, proponer, aprobar y rechazar.
// Mismas reglas que WhatsApp: proponer no ejecuta nada; aprobar reclama los
// pasos con `claimPlanSteps` y los ejecuta `runPlanSteps`, igual que el «Sí».
import { randomBytes } from "node:crypto";
import type { Charge } from "@encorto/domain";
import { MAX_PLAN_STEPS } from "../operations/operation.js";
import type {
  AssistantStore,
  PlanListFilter,
  PlanRecord,
  PlanStatus,
  PlanStep,
} from "../ports/assistant-store.js";
import type { EventOutbox } from "../ports/event-outbox.js";
import type { ChatTask } from "../ports/operator-chat-store.js";
import type { PatientWindow } from "../ports/patient-window.js";
import type { PaymentStore } from "../ports/payment-store.js";
import { runPlanSteps } from "./assistant-commands.js";
import type { AssistantDeps } from "./assistant-skills.js";
import { buildPlanSteps, PLAN_MS } from "./plan-from-message.js";

/** Estado interno del plan (ver `PlanStatus`). */
export function planStatus(plan: PlanRecord, now: Date): PlanStatus {
  if (plan.approved.length > 0)
    return plan.approved.length >= plan.steps.length
      ? "approved"
      : "partially_approved";
  if (plan.rejectedAt) return "rejected";
  return planClaimable(plan, now) ? "pending" : "expired";
}

/**
 * Todavía se pueden aprobar o rechazar pasos: vigente y sin reemplazar. Puede
 * haber varios a la vez (el de la operadora y cada «Mover cita» de paciente).
 */
export const planClaimable = (plan: PlanRecord, now: Date) =>
  !plan.rejectedAt &&
  !plan.supersededAt &&
  Date.parse(plan.expiresAt) > now.getTime() &&
  plan.pending.length > 0;

export type AppPlanStatus = NonNullable<PlanListFilter["status"]>;

/** Estado como lo ve la app: `pending` mientras quede algo por aprobar. */
export function appPlanStatus(plan: PlanRecord, now: Date): AppPlanStatus {
  if (planClaimable(plan, now)) return "pending";
  const status = planStatus(plan, now);
  return status === "approved" || status === "partially_approved"
    ? "done"
    : status;
}

/**
 * D37: en qué va HOY el cobro de un paso `charge`/`chargeNew` ya hecho. Se
 * deriva al leer, del cobro; el plan guardado no cambia.
 */
export type AppPlanChargeState = {
  chargeId: string;
  status:
    | "waiting"
    | "paid"
    | "confirmed"
    | "attended"
    | "missed"
    | "cancelled"
    | "expired";
  label: string;
};

export type AppPlanStep = {
  n: number;
  kind: PlanStep["kind"];
  summary: string;
  state: "pending" | "done" | "failed" | "skipped";
  result?: string;
  chargeState?: AppPlanChargeState;
};

/** Estado actual del cobro, con las palabras de la app. */
export function chargeStateOf(c: Charge): AppPlanChargeState {
  const at = (
    status: AppPlanChargeState["status"],
    label: string,
  ): AppPlanChargeState => ({ chargeId: c.id, status, label });
  if (c.status === "cancelled" || c.attendance === "cancelled")
    return at("cancelled", "Cancelado");
  const paid = c.status === "verified";
  if (c.attendance === "attended")
    return at("attended", paid ? "Pagado · ya vino" : "Ya vino");
  if (c.attendance === "missed")
    return at("missed", paid ? "Pagado · no vino" : "No vino");
  if (paid) return at("paid", "Pagado, confirmado por el banco");
  if (c.flow?.confirmed === "yes")
    return at("confirmed", "Confirmó su asistencia");
  if (c.status === "expired" || c.status === "rejected")
    return at("expired", "Venció sin pagarse");
  return at(
    "waiting",
    c.flow?.attendanceOnly
      ? "Mandado, esperando que confirme"
      : "Mandado, esperando al banco",
  );
}

/** Cobro de un paso ya ejecutado: el que creó (D31) o el que aprobó. */
function stepChargeId(plan: PlanRecord, n: number): string | undefined {
  const step = plan.steps.find((s) => s.n === n);
  const done = plan.results.find((r) => r.n === n);
  if (!step || done?.state !== "done") return undefined;
  if (step.kind !== "charge" && step.kind !== "chargeNew") return undefined;
  return done.chargeId ?? (step.kind === "charge" ? step.chargeId : undefined);
}

/** Tope de cobros que se leen para una página de planes. */
const PLAN_CHARGES_MAX = 100;

/**
 * Lee los cobros de los pasos ya hechos de estos planes (solo lectura). Si
 * un cobro no se puede leer, ese paso sale sin `chargeState`.
 */
export async function planCharges(
  store: Pick<PaymentStore, "get">,
  plans: readonly PlanRecord[],
): Promise<Map<string, Charge>> {
  const ids = new Set<string>();
  for (const plan of plans)
    for (const r of plan.results) {
      const id = stepChargeId(plan, r.n);
      if (id && ids.size < PLAN_CHARGES_MAX) ids.add(id);
    }
  const rows = await Promise.all(
    [...ids].map((id) => store.get(id).catch(() => null)),
  );
  return new Map(
    rows.filter((c): c is Charge => c !== null).map((c) => [c.id, c]),
  );
}

export type AppPlan = {
  id: string;
  status: AppPlanStatus;
  source: PlanRecord["source"];
  createdAt: string;
  expiresAt: string;
  steps: AppPlanStep[];
  missing?: { query: string; reason: string }[];
};

/** Plan en el formato del contrato (`Plan` en docs/api/openapi.yaml). */
export function toAppPlan(
  plan: PlanRecord,
  now: Date,
  /** D37: cobros de `planCharges`, para el estado actual de cada cobro. */
  charges?: ReadonlyMap<string, Charge>,
): AppPlan {
  const open = planClaimable(plan, now);
  return {
    id: plan.id,
    status: appPlanStatus(plan, now),
    source: plan.source,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt,
    steps: plan.steps.map((s) => {
      const done = plan.results.find((r) => r.n === s.n);
      const state: AppPlanStep["state"] = done
        ? done.state
        : plan.approved.includes(s.n) || (open && plan.pending.includes(s.n))
          ? "pending"
          : "skipped";
      const chargeId = charges ? stepChargeId(plan, s.n) : undefined;
      const charge = chargeId ? charges?.get(chargeId) : undefined;
      return {
        n: s.n,
        kind: s.kind,
        summary: s.summary,
        state,
        ...(done ? { result: done.result } : {}),
        ...(charge ? { chargeState: chargeStateOf(charge) } : {}),
      };
    }),
    ...(plan.missing && plan.missing.length > 0
      ? { missing: plan.missing }
      : {}),
  };
}

/** Cursor opaco de la lista de planes: `createdAt` + id del último. */
export const encodePlanCursor = (p: PlanRecord) =>
  Buffer.from(JSON.stringify([p.createdAt, p.id])).toString("base64url");

export function decodePlanCursor(
  cursor: string,
): PlanListFilter["before"] | null {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      !Number.isNaN(Date.parse(value[0])) &&
      typeof value[1] === "string" &&
      value[1].length > 0 &&
      value[1].length <= 128
    )
      return { createdAt: value[0], id: value[1] };
  } catch {}
  return null;
}

type Scoped = { assistant: AssistantStore; operatorId: string; now: Date };

/** Para publicar `plan.updated` (opcional: sin outbox no se avisa). */
type PlanEvents = { events?: EventOutbox; businessId?: string };

/**
 * Publica `plan.updated` con el estado actual del plan (best effort: si el
 * outbox falla, la app lo ve igual al recargar por REST).
 */
export async function publishPlanUpdated(
  d: PlanEvents,
  plan: PlanRecord,
  now: Date,
): Promise<void> {
  if (!d.events || !d.businessId) return;
  await d.events
    .publish(
      {
        businessId: d.businessId,
        operatorId: plan.operatorId,
        type: "plan.updated",
        data: { planId: plan.id, status: appPlanStatus(plan, now) },
      },
      now,
    )
    .catch(() => undefined);
}

export async function listAppPlans(
  d: Scoped & {
    /** D37: para el estado actual de los cobros (solo lectura). */
    store?: Pick<PaymentStore, "get">;
    status?: AppPlanStatus;
    before?: PlanListFilter["before"];
    limit: number;
  },
): Promise<{ items: AppPlan[]; nextCursor: string | null }> {
  const rows = await d.assistant.listPlans(
    d.operatorId,
    {
      ...(d.status ? { status: d.status } : {}),
      ...(d.before ? { before: d.before } : {}),
      limit: d.limit + 1,
    },
    d.now,
  );
  const page = rows.slice(0, d.limit);
  const last = page.at(-1);
  const charges = d.store ? await planCharges(d.store, page) : undefined;
  return {
    items: page.map((p) => toAppPlan(p, d.now, charges)),
    nextCursor: rows.length > d.limit && last ? encodePlanCursor(last) : null,
  };
}

/** Plan de esa operadora; otra operadora del consultorio no lo ve. */
export async function getAppPlan(
  d: Scoped & { planId: string },
): Promise<PlanRecord | null> {
  const plan = await d.assistant.getPlan(d.planId);
  return plan && plan.operatorId === d.operatorId ? plan : null;
}

export type ProposeResult =
  | { kind: "created"; plan: AppPlan }
  | { kind: "invalid"; message: string };

/**
 * `POST /v1/plans`: valida cada paso con `parseOperation` y la lista permitida
 * del asistente y lo guarda como plan pendiente (reemplaza al anterior). No
 * ejecuta ni escribe cobros: cada cobro queda como paso `chargeNew` y el
 * worker crea y aprueba el borrador al ejecutar el plan aprobado (invariante:
 * el api nunca escribe `payment_charges`). A diferencia del asistente, un paso
 * inválido rechaza todo (422).
 */
export async function proposeAppPlan(d: {
  assistant: AssistantStore;
  /** Solo se leen pacientes y cobros (el api pasa una vista de solo lectura). */
  store: PaymentStore;
  events?: EventOutbox;
  businessId: string;
  operatorId: string;
  steps: readonly string[];
  /** Hay un calendario conectado que acepta citas. */
  calendar: boolean;
  /** Ventana de WhatsApp por paciente; sin ella, `Mensaje` se rechaza. */
  messages?: PatientWindow;
  now: () => Date;
  id?: () => string;
}): Promise<ProposeResult> {
  if (d.steps.length === 0 || d.steps.length > MAX_PLAN_STEPS)
    return {
      kind: "invalid",
      message: `Manda entre 1 y ${MAX_PLAN_STEPS} pasos.`,
    };
  const planId = d.id?.() ?? randomBytes(8).toString("hex");
  // Identidad de la propuesta: los borradores de cobro derivan su id de aquí.
  const task: ChatTask = {
    id: `app-plan:${planId}`,
    operatorId: d.operatorId,
    command: "operacion",
    grantId: null,
  };
  const draft = await buildPlanSteps(
    {
      task,
      store: d.store,
      // La sesión de la app ya se validó en esta misma petición.
      allowed: async () => true,
      now: d.now,
      origin: "text",
      calendar: d.calendar,
      deferDrafts: true,
      ...(d.messages ? { messages: d.messages } : {}),
    },
    d.steps,
  );
  const [first] = draft.rejected;
  if (first)
    return {
      kind: "invalid",
      message: `Paso ${first.index + 1}: ${first.reason}.`,
    };
  if (draft.overflow > 0)
    return { kind: "invalid", message: "Son demasiados pasos o cobros." };
  if (draft.chargeProblem)
    return { kind: "invalid", message: draft.chargeProblem };
  if (draft.steps.length === 0)
    return {
      kind: "invalid",
      message:
        draft.missing.length > 0
          ? `No pude preparar ningún cobro: ${draft.missing
              .map((m) => `${m.query}, ${m.reason}`)
              .join(" ")}`
          : "No hay pasos que aprobar.",
    };
  const now = d.now();
  const plan = {
    id: planId,
    operatorId: d.operatorId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PLAN_MS).toISOString(),
    steps: draft.steps,
    source: "app" as const,
    ...(draft.missing.length > 0 ? { missing: draft.missing } : {}),
  };
  await d.assistant.savePlan(plan);
  await d.events?.publish(
    {
      businessId: d.businessId,
      operatorId: d.operatorId,
      type: "plan.created",
      data: {
        planId,
        steps: plan.steps.length,
        expiresAt: plan.expiresAt,
      },
    },
    now,
  );
  return {
    kind: "created",
    plan: toAppPlan(
      {
        ...plan,
        pending: plan.steps.map((s) => s.n),
        approved: [],
        results: [],
        queued: [],
      },
      now,
    ),
  };
}

export type DecisionResult =
  | { kind: "ok"; plan: PlanRecord }
  | { kind: "not_found" }
  | { kind: "conflict"; message: string };

const GONE = "El plan venció, ya se aprobó o fue reemplazado.";

/**
 * `POST /v1/plans/{id}/approve`: el toque en «Aprobar» es el «Sí». Reclama los
 * pasos de forma atómica (solo si ese plan sigue vigente: sin vencer, sin
 * decidir y sin que otro de su carril lo reemplazara) y los deja
 * en cola para que el worker los ejecute con `runPlanSteps`, el mismo código
 * del «Sí» de WhatsApp: el api no tiene credenciales de pey ni de WhatsApp.
 */
export async function approveAppPlan(
  d: Scoped & PlanEvents & { planId: string; selection: number[] | "all" },
): Promise<DecisionResult> {
  const plan = await getAppPlan(d);
  if (!plan) return { kind: "not_found" };
  if (!planClaimable(plan, d.now)) return { kind: "conflict", message: GONE };
  const claimed = await d.assistant.claimPlanSteps(
    d.operatorId,
    d.selection,
    d.now,
    { planId: d.planId, queue: true },
  );
  if (claimed.length === 0)
    return {
      kind: "conflict",
      message: "Esos pasos ya no están pendientes en el plan vigente.",
    };
  const after = await d.assistant.getPlan(d.planId);
  if (!after) return { kind: "not_found" };
  await publishPlanUpdated(d, after, d.now);
  return { kind: "ok", plan: after };
}

/** `POST /v1/plans/{id}/reject`: el «No»; descarta sin ejecutar nada. */
export async function rejectAppPlan(
  d: Scoped & PlanEvents & { planId: string },
): Promise<DecisionResult> {
  const plan = await getAppPlan(d);
  if (!plan) return { kind: "not_found" };
  if (!planClaimable(plan, d.now))
    return { kind: "conflict", message: "El plan ya no está pendiente." };
  const discarded = await d.assistant.rejectPlan(d.operatorId, d.now, {
    planId: d.planId,
  });
  if (discarded === 0)
    return { kind: "conflict", message: "El plan ya no está pendiente." };
  const after = await d.assistant.getPlan(d.planId);
  if (!after) return { kind: "not_found" };
  await publishPlanUpdated(d, after, d.now);
  return { kind: "ok", plan: after };
}

/**
 * Worker: ejecuta los pasos aprobados desde la app, uno por uno, con el mismo
 * `runPlanSteps` del «Sí» de WhatsApp, y guarda el resultado de cada paso.
 * Devuelve false si no había nada en cola.
 */
export async function runQueuedPlan(
  d: Omit<AssistantDeps, "task" | "allowed" | "sources"> &
    PlanEvents & {
      /** La operadora sigue activa (registro de operadoras). */
      hasOperator: (operatorId: string) => boolean;
      /**
       * Tras ejecutar: p. ej. publicar `charge.updated` de los cobros
       * tocados. `taskId` permite saber qué borradores creó (`chargeNew`).
       */
      after?: (steps: readonly PlanStep[], taskId: string) => Promise<void>;
    },
): Promise<boolean> {
  const execution = await d.assistant.claimPlanExecution(d.now());
  if (!execution) return false;
  const task: ChatTask = {
    id: `app-approve:${execution.planId}:${execution.steps
      .map((s) => s.n)
      .join(",")}`,
    operatorId: execution.operatorId,
    command: "operacion",
    grantId: null,
  };
  const results = await runPlanSteps(
    {
      ...d,
      task,
      allowed: async () => d.hasOperator(execution.operatorId),
    },
    execution.steps,
    { planId: execution.planId },
  );
  // Lo que no corrió (operadora dada de baja a medio plan) queda como fallido.
  for (const step of execution.steps)
    if (!results.some((r) => r.n === step.n))
      results.push({
        n: step.n,
        state: "failed",
        result: "⚠️ Tu acceso cambió antes de ejecutar este paso; no se hizo.",
      });
  await d.assistant.recordPlanResults(
    execution.operatorId,
    results,
    execution.planId,
  );
  await d.after?.(execution.steps, task.id).catch(() => undefined);
  const plan = await d.assistant.getPlan(execution.planId).catch(() => null);
  if (plan) await publishPlanUpdated(d, plan, d.now());
  return true;
}

/**
 * Worker: avisa `plan.updated` (`expired`) de los planes que vencieron sin
 * aprobar ni rechazar nada, una vez cada uno. Devuelve cuántos avisó.
 */
export async function publishExpiredPlans(d: {
  assistant: Pick<AssistantStore, "claimExpiredPlans">;
  events: EventOutbox;
  businessId: string;
  now: () => Date;
  limit?: number;
}): Promise<number> {
  const now = d.now();
  const expired = await d.assistant.claimExpiredPlans(now, d.limit ?? 20);
  for (const plan of expired) await publishPlanUpdated(d, plan, now);
  return expired.length;
}

/**
 * Tras un «Sí»/«No» por WhatsApp: avisa `plan.updated` del plan más reciente
 * de la operadora (el que acaba de cambiar), para que la app no recargue.
 */
export async function publishLatestPlanUpdated(d: {
  assistant: Pick<AssistantStore, "listPlans">;
  events: EventOutbox;
  businessId: string;
  operatorId: string;
  now: Date;
}): Promise<void> {
  const [latest] = await d.assistant
    .listPlans(d.operatorId, { limit: 1 }, d.now)
    .catch(() => []);
  if (latest) await publishPlanUpdated(d, latest, d.now);
}
