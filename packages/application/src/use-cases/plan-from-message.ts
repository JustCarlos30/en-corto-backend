// Mensaje libre → plan numerado. Lo que escribe queda pendiente de aprobación.
import { createHash } from "node:crypto";
import { type Attendance, formatPesos, type Patient } from "@encorto/domain";
import {
  formatPhone,
  formatWhen,
  prepareDrafts,
  resolveDrafts,
  type SkippedDraft,
} from "../operations/handlers/drafts.js";
import {
  MAX_DRAFTS,
  MAX_MESSAGE_STEPS,
  MAX_PLAN_STEPS,
  type Operation,
} from "../operations/operation.js";
import { parseOperation } from "../operations/parse.js";
import type { PlanStep } from "../ports/assistant-store.js";
import type { PatientWindow } from "../ports/patient-window.js";
import type { Planner } from "../ports/planner.js";
import type { SoulReader } from "../ports/soul-store.js";
import {
  ASSISTANT_PERSONA,
  ASSISTANT_SKILLS,
  type AssistantDeps,
  runSkill,
} from "./assistant-skills.js";
import { planQuestion, stepNumber } from "./conversation.js";
import { operatorMoveProblem } from "./operator-move.js";
import { messageRecipient } from "./patient-message.js";
import { loadSoul, SOUL_GUIDE, soulForPrompt } from "./soul.js";

const ATTENDANCE: Record<Attendance, string> = {
  scheduled: "queda con cita",
  attended: "sí llegó ✅",
  missed: "faltó ❌",
  cancelled: "canceló",
};

/** Nombre del paciente de un cobro, para no mostrar IDs internos. */
async function whoPays(
  d: Pick<AssistantDeps, "store">,
  id: string,
): Promise<string> {
  const charge = await d.store.get(id).catch(() => null);
  return charge ? `*${charge.patient.alias}*` : "el paciente";
}

/** Un plan del asistente vence a los 10 minutos sin respuesta. */
export const PLAN_MS = 600_000;

const normalize = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** ID del plan que propone una tarea del chat (determinista por tarea). */
export const planIdFor = (taskId: string) =>
  createHash("sha256")
    .update(JSON.stringify(["plan", taskId]))
    .digest("hex")
    .slice(0, 16);

/**
 * Convierte un mensaje libre (texto, audio transcrito o imagen) en un plan
 * numerado. Lo que escribe queda pendiente de `Aprobar todo` / `Aprobar 1,3`.
 */
export async function planFromMessage(
  d: AssistantDeps & {
    planner: Planner;
    text: string;
    image?: { data: Buffer; mime: string };
    /** `media`: imagen, audio o documento que pudo venir de un paciente. */
    origin: "text" | "media";
    /**
     * Alma del consultorio (D18): preferencia de la operadora para el tono y
     * los textos que propone. Solo llega al modelo; los pasos se validan
     * igual con o sin alma.
     */
    soul?: SoulReader;
    /**
     * Ventana de WhatsApp con cada paciente (D17). Sin esto, los pasos
     * `Mensaje` que proponga el modelo se rechazan.
     */
    messages?: PatientWindow;
  },
): Promise<string> {
  if (!(await d.allowed())) return "Sesión vencida. Escribe Entrar.";
  const pending = await d.assistant.pendingPlan(d.task.operatorId, d.now());
  // Sin sesión identificable no hay historial: cada mensaje empieza de cero.
  const history = d.task.grantId
    ? await d.assistant
        .conversation(d.task.operatorId, d.task.grantId, d.now())
        .catch(() => [])
    : [];
  const soul = await loadSoul(d.soul);
  const result = await d.planner({
    text: d.text,
    // El alma va citada en el mensaje; el sistema solo dice cómo usarla.
    ...(soul ? { soul: soulForPrompt(soul) } : {}),
    ...(history.length > 0 ? { history } : {}),
    ...(pending.length > 0
      ? { pending: pending.map((s) => `${s.n}. ${s.summary}`) }
      : {}),
    ...(d.image ? { image: d.image } : {}),
    now: d.now(),
    instructions: soul
      ? `${ASSISTANT_PERSONA}\n${SOUL_GUIDE}`
      : ASSISTANT_PERSONA,
    skills: [...ASSISTANT_SKILLS, ...(d.sources ?? []).map((s) => s.spec)],
    runSkill: (name, args) => runSkill(d, name, args),
  });
  if (!result)
    return "No pude preparar un plan. Usa los comandos de Ayuda; no se envió nada.";
  const prefix = d.simulated ? "SIMULACIÓN. " : "";
  const reply = clip(result.reply.trim(), 320);

  const draft = await buildPlanSteps(
    { ...d, calendar: Boolean(d.calendar) },
    result.steps,
  );
  const { steps, missing, chargeProblem, google } = draft;
  let { link } = draft;
  const discarded = draft.rejected.length + draft.overflow;

  const missingText =
    missing.length > 0
      ? `\n\n⚠️ Me falta para cobrar:\n${missing
          .map((m) => `• *${clip(m.query, 40)}*: ${m.reason}`)
          .join("\n")}`
      : "";
  const note = `${
    discarded > 0
      ? `\n⚠️ Descarté ${discarded} paso(s) no permitidos o inválidos.`
      : ""
  }${chargeProblem ? `\n⚠️ Cobro no preparado: ${chargeProblem}` : ""}${missingText}`;
  // Enlaces que el sistema manda a la propia operadora (no entran al plan).
  if (google) link = link ? `${link}\n\n${google}` : google;
  const linkText = link ? `\n\n${link}` : "";
  if (steps.length === 0)
    return link
      ? `${prefix}${reply ? `${reply}\n\n` : ""}${link}${note}`
      : `${prefix}${reply || "No hay acciones que proponer."}${note}`;
  if (!(await d.allowed())) return "Sesión vencida; no se guardó el plan.";
  const now = d.now();
  await d.assistant.savePlan({
    id: planIdFor(d.task.id),
    operatorId: d.task.operatorId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PLAN_MS).toISOString(),
    steps,
    source: "assistant",
    ...(missing.length > 0 ? { missing } : {}),
  });
  const attests = steps.some((s) => s.kind === "patient" && s.consent)
    ? "\nℹ️ Al confirmar, declaras que acepta mensajes y cobros."
    : "";
  return `${prefix}${reply ? `${reply}\n\n` : ""}${steps
    .map((s) => `${stepNumber(s.n)} ${s.summary}`)
    .join("\n")}${note}${attests}\n\n${planQuestion(steps.length)}${linkText}`;
}

/** Plan armado a partir de los `steps` propuestos, antes de guardarlo. */
export type PlanDraft = {
  steps: PlanStep[];
  /** Pasos descartados: posición en la entrada (desde 0) y motivo. */
  rejected: { index: number; reason: string }[];
  /** Pasos válidos que no cupieron (máximo de pasos o de cobros). */
  overflow: number;
  /** «Me falta para cobrar». */
  missing: SkippedDraft[];
  chargeProblem: string;
  /** Enlaces de un uso que el sistema manda a la propia operadora. */
  link: string;
  google: string;
};

/** Dependencias para validar pasos; no envían nada ni escriben fuera de borradores. */
export type PlanBuildDeps = Pick<
  AssistantDeps,
  "task" | "store" | "allowed" | "now" | "connect" | "linkGoogle"
> & {
  /** `media`: imagen, audio o documento que pudo venir de un paciente. */
  origin: "text" | "media";
  /** Hay un calendario conectado que acepta citas (ADR 0018). */
  calendar: boolean;
  /**
   * No escribir borradores al proponer (API v1): cada cobro queda como paso
   * `chargeNew` y el worker crea y aprueba el borrador al ejecutar el plan
   * aprobado. Así el api nunca escribe en `payment_charges`.
   */
  deferDrafts?: boolean;
  /**
   * Ventana de WhatsApp con cada paciente. Sin esto, los pasos `Mensaje` se
   * rechazan: los mensajes a pacientes no están activados.
   */
  messages?: PatientWindow;
};

const INVALID = "formato inválido o paso no permitido";

/**
 * Por qué la operadora no puede mover esa cita, o null. Es su propia decisión:
 * no hace falta que el paciente haya pedido el cambio (D17). La misma regla se
 * revisa otra vez al ejecutar (`moveByOperator`).
 */
async function moveProblem(
  d: PlanBuildDeps,
  op: { id: string; at: string },
): Promise<string | null> {
  const charge = await d.store.get(op.id).catch(() => null);
  return operatorMoveProblem(charge, op.at, d.task.operatorId, d.now());
}

/**
 * Por qué no entra un `Mensaje`, o el paciente que lo recibe. Solo por texto
 * de la operadora (lo que llega en medios puede venir de un paciente), un
 * paciente por paso, sin repetir paciente y con tope por plan.
 */
async function messageProblem(
  d: PlanBuildDeps,
  op: { phone: string; text: string },
  others: readonly PlanStep[],
): Promise<string | Patient> {
  if (!d.messages)
    return "los mensajes a pacientes no están activados en este consultorio";
  if (d.origin !== "text")
    return "lo que llega en medios no se vuelve mensaje a un paciente";
  const queued = others.filter((o) => o.kind === "message");
  if (queued.length >= MAX_MESSAGE_STEPS)
    return `máximo ${MAX_MESSAGE_STEPS} mensajes a pacientes por plan`;
  if (queued.some((o) => o.phone === op.phone))
    return "ya hay un mensaje para ese paciente en el plan";
  const check = await messageRecipient(
    { store: d.store, window: d.messages, now: d.now },
    op.phone,
  );
  return "reason" in check ? check.reason : check.patient;
}

/**
 * Valida cada paso con `parseOperation` y la lista permitida del asistente y
 * arma el plan numerado. Los cobros a pacientes conocidos se preparan como
 * borradores (no se envían); los que faltan van a `missing`. Lo usan el
 * asistente (WhatsApp y app) y `POST /v1/plans`.
 */
export async function buildPlanSteps(
  d: PlanBuildDeps,
  raw: readonly string[],
): Promise<PlanDraft> {
  const entries: Extract<Operation, { kind: "drafts" }>["entries"] = [];
  const others: Exclude<PlanStep, { kind: "charge" }>[] = [];
  const rejected: { index: number; reason: string }[] = [];
  let overflow = 0;
  // Conectar solo manda a la operadora su propio enlace de un uso; la
  // autorización real la da ella en el proveedor, así que no pasa por el plan.
  let link = "";
  let google = "";
  for (const [index, text] of raw.slice(0, MAX_PLAN_STEPS).entries()) {
    const op = parseOperation(text);
    if (op?.kind === "connect" && d.connect) {
      if (!link) link = await d.connect(op.provider);
    } else if (op?.kind === "googleLink" && d.linkGoogle) {
      // Igual que Conectar: el enlace es suyo y la vinculación espera su Sí.
      if (!google) google = await d.linkGoogle();
    } else if (op?.kind === "drafts") entries.push(...op.entries);
    else if (op?.kind === "remind" && Date.parse(op.at) > d.now().getTime())
      others.push({
        n: 0,
        ...op,
        summary: `⏰ Recordarle a ${await whoPays(d, op.id)} su pago · ${formatWhen(op.at)}`,
      });
    else if (op?.kind === "attendance")
      others.push({
        n: 0,
        ...op,
        summary: `📋 ${await whoPays(d, op.id)} ${ATTENDANCE[op.value]}`,
      });
    else if (op?.kind === "patient") {
      // El consentimiento lo declara la operadora al aprobar el plan, que lo
      // muestra explícito. Lo que diga una foto o un audio no basta por sí solo.
      const consent = op.consent;
      if (others.some((o) => o.kind === "patient" && o.phone === op.phone))
        rejected.push({ index, reason: "teléfono repetido en el plan" });
      else
        others.push({
          n: 0,
          kind: "patient",
          alias: op.alias,
          phone: op.phone,
          consent,
          summary: `👤 Alta de *${op.alias}* · ${formatPhone(op.phone)}${consent ? "" : " · sin mensajes ni cobros"}`,
        });
    } else if (op?.kind === "move") {
      const problem = others.some(
        (o) => o.kind === "move" && o.chargeId === op.id,
      )
        ? "esa cita ya se mueve en este plan"
        : await moveProblem(d, op);
      if (problem) rejected.push({ index, reason: problem });
      else
        others.push({
          n: 0,
          kind: "move",
          chargeId: op.id,
          at: op.at,
          by: "operator",
          summary: `📅 Mover la cita de ${await whoPays(d, op.id)} al ${formatWhen(op.at)}`,
        });
    } else if (op?.kind === "message") {
      const problem = await messageProblem(d, op, others);
      if (typeof problem === "string")
        rejected.push({ index, reason: problem });
      else
        others.push({
          n: 0,
          kind: "message",
          phone: op.phone,
          alias: problem.alias,
          text: op.text,
          summary: `💬 Mensaje a *${problem.alias}* · ${formatPhone(op.phone)}: «${op.text}»`,
        });
    } else if (op?.kind === "event" && d.calendar)
      // Solo con un calendario conectado que acepte citas (ADR 0018).
      others.push({
        n: 0,
        ...op,
        summary: `📅 Agendar *${op.title}* · ${formatWhen(op.start)}`,
      });
    else if (op?.kind === "remember" && d.origin === "text")
      // Lo que llega en medios puede venir de un paciente: nunca es memoria.
      others.push({
        n: 0,
        ...op,
        summary: `🧠 Recordar: *${op.subject}*, ${op.fact}`,
      });
    else rejected.push({ index, reason: whyRejected(op, d) });
  }
  overflow += Math.max(0, raw.length - MAX_PLAN_STEPS);
  if (entries.length > MAX_DRAFTS) {
    overflow += entries.length - MAX_DRAFTS;
    entries.length = MAX_DRAFTS;
  }

  // Un cobro a alguien que se da de alta en este mismo plan se prepara al
  // aprobar, después del alta: así basta un solo «Sí».
  const newPatients = others.filter((o) => o.kind === "patient");
  const isNew = (query: string) => {
    const digits = query.replace(/\D/g, "").slice(-10);
    return newPatients.some(
      (p) =>
        (digits.length === 10 && digits === p.phone) ||
        normalize(query) === normalize(p.alias),
    );
  };
  const fresh: PlanStep[] = entries
    .filter((e) => isNew(e.query))
    .map((e) => {
      const alias =
        newPatients.find(
          (p) =>
            e.query.replace(/\D/g, "").slice(-10) === p.phone ||
            normalize(e.query) === normalize(p.alias),
        )?.alias ?? e.query;
      return {
        n: 0,
        kind: "chargeNew",
        entry: { ...e, query: e.query },
        summary: `💸 *$${formatPesos(e.amountMinor)}* a *${alias}* (tras el alta) · ${formatWhen(e.appointmentAt)} · ${e.concept}`,
      };
    });
  const known = entries.filter((e) => !isNew(e.query));

  const steps: PlanStep[] = [];
  let chargeProblem = "";
  let missing: SkippedDraft[] = [];
  if (known.length > 0 && d.deferDrafts) {
    // Solo lectura: se valida a quién se cobra, el borrador lo crea el worker.
    const found = await resolveDrafts({
      entries: known,
      store: d.store,
      partial: true,
    });
    if ("error" in found) chargeProblem = found.error;
    else {
      missing = found.skipped;
      for (const { i: _, patient, ...e } of found.resolved)
        steps.push({
          n: 0,
          kind: "chargeNew",
          // El teléfono resuelve al mismo paciente sin ambigüedad al ejecutar.
          entry: { ...e, query: patient.phone },
          summary: `💸 *$${formatPesos(e.amountMinor)}* a *${patient.alias}* · ${formatWhen(e.appointmentAt)} · ${e.concept}`,
        });
    }
  } else if (known.length > 0) {
    // Parcial: los que sí se pueden cobrar entran al plan; a los demás se les
    // dice qué falta, en vez de perder todo el lote por uno.
    const prepared = await prepareDrafts({
      entries: known,
      task: d.task,
      store: d.store,
      allowed: d.allowed,
      now: d.now,
      partial: true,
    });
    if ("error" in prepared) chargeProblem = prepared.error;
    else {
      missing = prepared.skipped;
      for (const c of prepared.charges)
        steps.push({
          n: 0,
          kind: "charge",
          chargeId: c.id,
          summary: `💸 *$${formatPesos(c.amountMinor)}* a *${c.patient.alias}* · ${formatWhen(c.appointmentAt)} · ${c.concept}`,
        });
    }
  }
  // Altas antes que sus cobros: los pasos se ejecutan en este orden.
  const queue = [...others, ...fresh];
  const room = MAX_PLAN_STEPS - steps.length;
  overflow += Math.max(0, queue.length - room);
  steps.push(...queue.slice(0, room));
  for (const [i, step] of steps.entries()) step.n = i + 1;
  return { steps, rejected, overflow, missing, chargeProblem, link, google };
}

/** Por qué un paso no entra al plan, en palabras de la operadora. */
function whyRejected(op: Operation | null, d: PlanBuildDeps): string {
  if (op?.kind === "remind") return "la fecha del recordatorio ya pasó";
  if (op?.kind === "event") return "no hay un calendario conectado";
  if (op?.kind === "remember")
    return "lo que llega en medios no se vuelve memoria";
  if (
    (op?.kind === "connect" && !d.connect) ||
    (op?.kind === "googleLink" && !d.linkGoogle)
  )
    return "eso no es un paso del plan";
  return INVALID;
}
