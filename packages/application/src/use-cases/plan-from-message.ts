// Mensaje libre → plan numerado. Lo que escribe queda pendiente de aprobación.
import { createHash } from "node:crypto";
import { type Attendance, formatPesos, type Patient } from "@encorto/domain";
import { liveTwin } from "../operations/handlers/charges.js";
import {
  formatPhone,
  formatWhen,
  prepareDrafts,
  resolveDrafts,
  type SkippedDraft,
} from "../operations/handlers/drafts.js";
import { statusLabel } from "../operations/handlers/schedule.js";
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
import { cancelBlocked } from "./app-charges.js";
import {
  ASSISTANT_PERSONA,
  ASSISTANT_SKILLS,
  type AssistantDeps,
  runSkill,
} from "./assistant-skills.js";
import {
  type BusinessFacts,
  type BusinessFactsReader,
  businessForPrompt,
  defaultDeposit,
  hasDeposit,
  noDepositHint,
} from "./business-facts.js";
import { appText, stepNumber } from "./conversation.js";
import { operatorMoveProblem } from "./operator-move.js";
import { appointmentPast, pastQuestion } from "./past-appointment.js";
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
  return charge ? `*${charge.patient.alias}*` : "el cliente";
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
    /**
     * Precio, anticipo y tipo del negocio (alta de la cuenta). Van al modelo
     * como dato citado y el anticipo se aplica a los cobros que no traen uno.
     * Sin esto (cuentas fijas) el modelo usa la memoria o pregunta.
     */
    business?: BusinessFactsReader;
  },
): Promise<string> {
  if (!(await d.allowed())) return "Sesión vencida. Escribe Entrar.";
  const facts = d.business
    ? await d.business(d.task.operatorId).catch(() => null)
    : null;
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
    // Precio, anticipo y cómo llamar a quien atiende: dato citado, no regla.
    business: businessForPrompt(facts),
    // El alma va citada en el mensaje; el sistema solo dice cómo usarla.
    ...(soul ? { soul: soulForPrompt(soul) } : {}),
    ...(history.length > 0 ? { history } : {}),
    ...(pending.length > 0
      ? { pending: await Promise.all(pending.map((s) => pendingLine(d, s))) }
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

  // Sin anticipo conocido (ni en el alta ni en memoria): el primer cobro sin
  // anticipo lo avisa (D27). Es el respaldo: el anticipo se pide en el alta.
  const remembered =
    !hasDeposit(facts) &&
    (await Promise.resolve()
      .then(() => d.assistant.recall())
      .then((all) =>
        all.some((f) => /anticipo/i.test(`${f.subject} ${f.fact}`)),
      )
      .catch(() => true));
  const draft = await buildPlanSteps(
    {
      ...d,
      calendar: Boolean(d.calendar),
      facts,
      ...(!hasDeposit(facts) && !remembered
        ? { depositHint: noDepositHint(facts) }
        : {}),
    },
    result.steps,
  );
  const { steps, missing, chargeProblem, link, depositHint } = draft;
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
  const linkText = link ? `\n\n${link}` : "";
  if (steps.length === 0)
    return appText(
      link
        ? `${prefix}${reply ? `${reply}\n\n` : ""}${link}${note}`
        : `${prefix}${reply || "No hay acciones que proponer."}${note}`,
    );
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
  // Chat de la app: el plan va como tarjeta con botones (`planId`). Se deja
  // la lista numerada (contexto del modelo en el siguiente turno; la app
  // móvil la oculta) y no se piden «Sí»/«No» ni «Aprobar 1,3» por texto.
  // El aviso «Sin anticipo…» va una vez en la respuesta (la tarjeta ya lo
  // lleva en su paso): se quita de la línea de la lista.
  const said = depositHint
    ? `${reply ? `${reply} ` : ""}${depositHint}`
    : reply;
  return appText(
    `${prefix}${said ? `${said}\n\n` : ""}${steps
      .map(
        (s) =>
          `${stepNumber(s.n)} ${depositHint ? s.summary.replace(` · ${depositHint}`, "") : s.summary}`,
      )
      .join("\n")}${note}${attests}${linkText}`,
  );
}

/**
 * Un paso del plan pendiente como lo ve el modelo. Un cobro lleva además su
 * `Cobrar` exacto, para que una corrección («el anticipo es de 200») lo
 * vuelva a proponer igual con el anticipo, sin adivinar fecha ni teléfono.
 */
async function pendingLine(
  d: Pick<AssistantDeps, "store">,
  s: PlanStep,
): Promise<string> {
  const line = `${s.n}. ${s.summary}`;
  const cobrar = (e: {
    query: string;
    amountMinor: number;
    appointmentAt: string;
    concept: string;
    depositMinor?: number | undefined;
    pastOk?: true | undefined;
  }) =>
    ` → Cobrar ${e.query} | ${formatPesos(e.amountMinor)} | ${e.appointmentAt} | ${e.concept}${e.depositMinor ? ` | anticipo ${formatPesos(e.depositMinor)}` : ""}${e.pastOk ? " | ya pasó" : ""}`;
  if (s.kind === "chargeNew") return `${line}${cobrar(s.entry)}`;
  if (s.kind !== "charge") return line;
  const c = await d.store.get(s.chargeId).catch(() => null);
  return c
    ? `${line}${cobrar({ ...c, query: c.patient.phone, pastOk: s.pastOk })}`
    : line;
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
  /**
   * Aviso «Sin anticipo…» que quedó en el resumen de un cobro (D27), o "".
   * El asistente lo repite una vez en su respuesta.
   */
  depositHint: string;
};

/** Dependencias para validar pasos; no envían nada ni escriben fuera de borradores. */
export type PlanBuildDeps = Pick<
  AssistantDeps,
  "task" | "store" | "allowed" | "now" | "connect"
> & {
  /** `media`: imagen, audio o documento que pudo venir de un paciente. */
  origin: "text" | "media";
  /** Hay un calendario conectado que acepta citas (ADR 0018). */
  calendar: boolean;
  /**
   * Datos del negocio: un `Cobrar` sin anticipo toma el anticipo del negocio
   * (si es mayor que 0 y menor que el importe), para que el cliente pueda
   * elegir anticipo o total en WhatsApp.
   */
  facts?: BusinessFacts | null;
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
  /**
   * Aviso para un cobro sin anticipo cuando el negocio no tiene anticipo
   * conocido (ni en el alta ni en memoria; D27). Va una sola vez, en el
   * resumen del primer cobro sin anticipo. Sin esto no se avisa (formularios).
   */
  depositHint?: string;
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
    return "los mensajes a clientes no están activados en tu negocio";
  if (d.origin !== "text")
    return "lo que llega en medios no se vuelve mensaje a un cliente";
  const queued = others.filter((o) => o.kind === "message");
  if (queued.length >= MAX_MESSAGE_STEPS)
    return `máximo ${MAX_MESSAGE_STEPS} mensajes a clientes por plan`;
  if (queued.some((o) => o.phone === op.phone))
    return "ya hay un mensaje para ese cliente en el plan";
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
  // Conectar solo le dice a la operadora dónde conectar (Ajustes); la
  // autorización real la da ella en el proveedor, así que no pasa por el plan.
  let link = "";
  for (const [index, text] of raw.slice(0, MAX_PLAN_STEPS).entries()) {
    const op = parseOperation(text);
    if (op?.kind === "connect" && d.connect) {
      if (!link) link = await d.connect(op.provider);
    } else if (op?.kind === "drafts")
      entries.push(...op.entries.map((e) => withDeposit(e, d.facts)));
    else if (op?.kind === "remind" && Date.parse(op.at) > d.now().getTime())
      others.push({
        n: 0,
        ...op,
        summary: `⏰ Recordarle a ${await whoPays(d, op.id)} su pago · ${formatWhen(op.at)}`,
      });
    else if (op?.kind === "cancel" && d.origin === "text")
      // Lo que llega en medios puede venir de un paciente: nunca cancela.
      for (const id of op.ids) {
        const charge = await d.store.get(id).catch(() => null);
        const problem = !charge
          ? "ese cobro no existe"
          : others.some((o) => o.kind === "cancel" && o.chargeId === id)
            ? "ese cobro ya se cancela en este plan"
            : cancelBlocked(charge, d.task.operatorId);
        if (problem || !charge)
          rejected.push({
            index,
            reason: (problem ?? INVALID).replace(/\.$/, ""),
          });
        else
          others.push({
            n: 0,
            kind: "cancel",
            chargeId: id,
            summary: `🗑️ Cancelar el cobro de *${charge.patient.alias}* · *$${formatPesos(charge.amountMinor)}* · ${formatWhen(charge.appointmentAt)} (${statusLabel(charge.status)})`,
          });
      }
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
          summary: patientSummary(
            op,
            (await d.store.patients(op.phone).catch(() => []))[0],
          ),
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
  // Una cita que ya pasó no se cobra en silencio (D27): va a «Me falta» con la
  // pregunta, salvo que ella lo haya confirmado (`| ya pasó`).
  const held = await holdPast(d, entries);
  entries.splice(0, entries.length, ...held.keep);
  // Cobros sin anticipo: el primero lleva el aviso «Sin anticipo…».
  const bare = new Set<PlanStep>();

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
      const step: PlanStep = {
        n: 0,
        kind: "chargeNew",
        entry: { ...e, query: e.query },
        summary: `💸 *$${formatPesos(e.amountMinor)}* a *${alias}* (tras el alta)${depositLabel(e)} · ${formatWhen(e.appointmentAt)} · ${e.concept}`,
      };
      if (!e.depositMinor) bare.add(step);
      return step;
    });
  // Reintento de una cita que ya tiene cobro vivo sin pagar (D24): no se
  // prepara otro; se reofrece el existente (o se le recuerda el pago).
  const twins = await splitTwins(
    d,
    entries.filter((e) => !isNew(e.query)),
  );
  const known = twins.fresh;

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
      for (const { i: _, patient, ...e } of found.resolved) {
        const step: PlanStep = {
          n: 0,
          kind: "chargeNew",
          // El teléfono resuelve al mismo paciente sin ambigüedad al ejecutar.
          entry: { ...e, query: patient.phone },
          summary: `💸 *$${formatPesos(e.amountMinor)}* a *${patient.alias}*${depositLabel(e)} · ${formatWhen(e.appointmentAt)} · ${e.concept}`,
        };
        if (!e.depositMinor) bare.add(step);
        steps.push(step);
      }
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
      for (const c of prepared.charges) {
        const step: PlanStep = {
          n: 0,
          kind: "charge",
          chargeId: c.id,
          summary: `💸 *$${formatPesos(c.amountMinor)}* a *${c.patient.alias}*${depositLabel({ ...c, depositPercent: prepared.entryOf.get(c.id)?.depositPercent })} · ${formatWhen(c.appointmentAt)} · ${c.concept}`,
          ...(prepared.entryOf.get(c.id)?.pastOk
            ? { pastOk: true as const }
            : {}),
        };
        if (!c.depositMinor) bare.add(step);
        steps.push(step);
      }
    }
  }
  missing = [...missing, ...twins.missing, ...held.missing];
  // Altas antes que sus cobros: los pasos se ejecutan en este orden.
  const queue = [...twins.steps, ...others, ...fresh];
  const room = MAX_PLAN_STEPS - steps.length;
  overflow += Math.max(0, queue.length - room);
  steps.push(...queue.slice(0, room));
  for (const [i, step] of steps.entries()) step.n = i + 1;
  // Si en este mismo plan ella ya fija el anticipo (`Recuerda … anticipo`),
  // no se avisa.
  const settingDeposit = steps.some(
    (s) => s.kind === "remember" && /anticipo/i.test(`${s.subject} ${s.fact}`),
  );
  const first = steps.find((s) => bare.has(s));
  const depositHint =
    d.depositHint && first && !settingDeposit ? d.depositHint : "";
  if (first && depositHint) first.summary += ` · ${depositHint}`;
  return {
    steps,
    rejected,
    overflow,
    missing,
    chargeProblem,
    link,
    depositHint,
  };
}

/**
 * Aparta los `Cobrar` de citas que ya pasaron (más de 15 min, D27) sin la
 * confirmación `| ya pasó`: van a «Me falta» con la pregunta. Solo lectura.
 */
async function holdPast(
  d: PlanBuildDeps,
  entries: Extract<Operation, { kind: "drafts" }>["entries"],
): Promise<{ keep: typeof entries; missing: SkippedDraft[] }> {
  const keep: typeof entries = [];
  const missing: SkippedDraft[] = [];
  for (const entry of entries) {
    if (entry.pastOk || !appointmentPast(entry.appointmentAt, d.now())) {
      keep.push(entry);
      continue;
    }
    const found = await d.store.patients(entry.query).catch(() => []);
    missing.push({
      query:
        found.length === 1 ? (found[0]?.alias ?? entry.query) : entry.query,
      reason: pastQuestion(entry.appointmentAt, d.now()),
    });
  }
  return { keep, missing };
}

type DraftEntry = Extract<Operation, { kind: "drafts" }>["entries"][number];

/**
 * Anticipo de un `Cobrar`: el que ella dijo para este cobro (0 = «sin
 * anticipo») → el del negocio (fijo o % de este importe). El porcentaje se
 * vuelve centavos aquí, al preparar, y queda en el cobro como `depositMinor`.
 */
function withDeposit(
  e: DraftEntry,
  facts: BusinessFacts | null | undefined,
): DraftEntry {
  if (e.depositMinor === 0) {
    const { depositMinor: _, depositPercent: __, ...rest } = e;
    return rest;
  }
  if (e.depositMinor !== undefined) return e;
  const deposit = defaultDeposit(facts, e.amountMinor);
  if (deposit === undefined) return e;
  const percent = facts?.depositPercent ?? 0;
  return {
    ...e,
    depositMinor: deposit,
    ...(percent > 0 ? { depositPercent: percent } : {}),
  };
}

/** « · anticipo $150.00 (30 %)» o « · anticipo $200.00»; "" sin anticipo. */
function depositLabel(e: {
  depositMinor?: number | undefined;
  depositPercent?: number | undefined;
}): string {
  if (!e.depositMinor) return "";
  return ` · anticipo *$${formatPesos(e.depositMinor)}*${e.depositPercent ? ` (${e.depositPercent} %)` : ""}`;
}

/** Un recordatorio de pago propuesto sale después de que venza el plan. */
const REMIND_AFTER_MS = PLAN_MS + 60_000;

/**
 * Separa los `Cobrar` de citas que ya tienen un cobro vivo sin pagar (mismo
 * cliente y mismo instante): invitación sin contestar → paso `remind` que la
 * reenvía; cobro pendiente de pago → recordatorio de pago; enviándose o por
 * revisar → «Me falta» con el motivo. Solo lectura.
 */
async function splitTwins(
  d: PlanBuildDeps,
  entries: Extract<Operation, { kind: "drafts" }>["entries"],
): Promise<{
  fresh: typeof entries;
  steps: PlanStep[];
  missing: SkippedDraft[];
}> {
  const fresh: typeof entries = [];
  const steps: PlanStep[] = [];
  const missing: SkippedDraft[] = [];
  for (const entry of entries) {
    const found = await d.store.patients(entry.query).catch(() => []);
    const patient = found.length === 1 ? found[0] : undefined;
    const twin = patient?.consent
      ? await liveTwin(d.store, {
          id: "",
          patient,
          appointmentAt: entry.appointmentAt,
        }).catch(() => undefined)
      : undefined;
    if (!twin) {
      fresh.push(entry);
      continue;
    }
    const who = `*${twin.patient.alias}*`;
    const when = formatWhen(twin.appointmentAt);
    if (twin.status === "offered")
      steps.push({
        n: 0,
        kind: "remind",
        id: twin.id,
        at: new Date(d.now().getTime() + REMIND_AFTER_MS).toISOString(),
        summary: `📨 Reenviarle a ${who} la invitación de su cita · ${when} (ya tiene cobro; no se crea otro)`,
      });
    else if (twin.status === "pending")
      steps.push({
        n: 0,
        kind: "remind",
        id: twin.id,
        at: new Date(d.now().getTime() + REMIND_AFTER_MS).toISOString(),
        summary: `⏰ Recordarle a ${who} su pago · ${when} (ya tiene cobro; no se crea otro)`,
      });
    else
      missing.push({
        query: entry.query,
        reason: `ya tiene un cobro para esa cita (${statusLabel(twin.status)}); no creo otro.`,
      });
  }
  return { fresh, steps, missing };
}

/**
 * Resumen de un alta. Si el teléfono ya es de otro cliente, lo dice: aprobar
 * no crea a otra persona, actualiza a esa (`savePatient` guarda por teléfono).
 */
export function patientSummary(
  op: { alias: string; phone: string; consent: boolean },
  existing: Pick<Patient, "alias"> | undefined,
): string {
  const tail = op.consent ? "" : " · sin mensajes ni cobros";
  if (!existing)
    return `👤 Alta de *${op.alias}* · ${formatPhone(op.phone)}${tail}`;
  if (normalize(existing.alias) === normalize(op.alias))
    return `👤 Actualizar a *${existing.alias}* · ${formatPhone(op.phone)}${tail}`;
  return `👤 ⚠️ El ${formatPhone(op.phone)} ya es de *${existing.alias}*: al aprobar se cambia su nombre a *${op.alias}* (no se crea otro cliente)${tail}`;
}

/** Por qué un paso no entra al plan, en palabras de la operadora. */
function whyRejected(op: Operation | null, d: PlanBuildDeps): string {
  if (op?.kind === "remind") return "la fecha del recordatorio ya pasó";
  if (op?.kind === "event") return "no hay un calendario conectado";
  if (op?.kind === "remember")
    return "lo que llega en medios no se vuelve memoria";
  if (op?.kind === "connect" && !d.connect) return "eso no es un paso del plan";
  return INVALID;
}
