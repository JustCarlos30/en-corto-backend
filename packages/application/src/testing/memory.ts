// Fakes en memoria de los puertos de la API v1, solo para pruebas. Imitan el
// contrato (rotación con revocación de familia, cursor creciente), no Mongo.
import { randomUUID } from "node:crypto";
import {
  type AppEvent,
  type AppSession,
  type Charge,
  type ChatMessage,
  dayTallyCounts,
  type Patient,
} from "@encorto/domain";
import type { AppChatQueue, AppChatTask } from "../ports/app-chat-queue.js";
import { appChatTaskId } from "../ports/app-chat-queue.js";
import type {
  AppSessionAccess,
  AppSessionStore,
} from "../ports/app-session-store.js";
import type {
  AssistantStore,
  ChatTurn,
  MemoryFact,
  PlanRecord,
} from "../ports/assistant-store.js";
import type {
  ChargeRequest,
  ChargeRequestQueue,
  ChargeRequestWorker,
} from "../ports/charge-requests.js";
import {
  type ChatHistoryStore,
  InvalidChatCursor,
} from "../ports/chat-history-store.js";
import type {
  AppConnectReturn,
  ConnectionCloseQueue,
  ConnectionProvider,
  ConnectionReturnStore,
  ConnectionStore,
  SealedCode,
  StoredConnection,
} from "../ports/connection-store.js";
import type { EventOutbox } from "../ports/event-outbox.js";
import type {
  ChargeListOptions,
  PaymentStore,
} from "../ports/payment-store.js";
import { CANCELLABLE_STATUSES } from "../use-cases/app-charges.js";
import { UNCERTAIN_GRACE_MS } from "../use-cases/codi-uncertain.js";
import {
  CALENDAR_PAST_MS,
  calendarClaimable,
  calendarRecent,
} from "../use-cases/confirmed-calendar.js";
import {
  OPERATOR_MOVE_STATUSES,
  stepAfterOperatorMove,
} from "../use-cases/operator-move.js";

type Row = AppSession & {
  accessHash: string;
  refreshHash: string;
  usedRefresh: string[];
};

export function memoryAppSessions(): AppSessionStore & { rows: Row[] } {
  const rows: Row[] = [];
  const view = (r: Row): AppSessionAccess => ({
    id: r.id,
    operatorId: r.operatorId,
    phone: r.phone,
    scope: r.scope,
  });
  const revokeFamily = (familyId: string, now: Date) => {
    for (const r of rows)
      if (r.familyId === familyId) r.revokedAt ??= now.toISOString();
  };
  return {
    rows,
    async open(s) {
      const id = randomUUID();
      rows.push({
        id,
        familyId: id,
        operatorId: s.operatorId,
        phone: s.phone,
        scope: s.scope,
        ...(s.label ? { label: s.label } : {}),
        createdAt: s.now.toISOString(),
        lastUsedAt: s.now.toISOString(),
        accessExpiresAt: s.accessExpiresAt.toISOString(),
        refreshExpiresAt: s.refreshExpiresAt.toISOString(),
        accessHash: s.accessHash,
        refreshHash: s.refreshHash,
        usedRefresh: [],
      });
      return id;
    },
    async access(hash, now) {
      const r = rows.find((x) => x.accessHash === hash);
      return r && !r.revokedAt && new Date(r.accessExpiresAt) > now
        ? view(r)
        : null;
    },
    async rotate(hash, next, now) {
      const reused = rows.find((x) => x.usedRefresh.includes(hash));
      if (reused) {
        revokeFamily(reused.familyId, now);
        return { status: "reused" };
      }
      const r = rows.find((x) => x.refreshHash === hash);
      if (!r || r.revokedAt || new Date(r.refreshExpiresAt) <= now)
        return { status: "invalid" };
      r.usedRefresh.push(hash);
      r.refreshHash = next.refreshHash;
      r.accessHash = next.accessHash;
      r.accessExpiresAt = next.accessExpiresAt.toISOString();
      r.refreshExpiresAt = next.refreshExpiresAt.toISOString();
      r.lastUsedAt = now.toISOString();
      return { status: "rotated", session: view(r) };
    },
    async list(operatorId, now) {
      return rows
        .filter(
          (r) =>
            r.operatorId === operatorId &&
            !r.revokedAt &&
            new Date(r.refreshExpiresAt) > now,
        )
        .map(({ accessHash, refreshHash, usedRefresh, ...s }) => s)
        .reverse();
    },
    async revoke(sessionId, operatorId, now) {
      const r = rows.find(
        (x) => x.id === sessionId && x.operatorId === operatorId,
      );
      if (!r || r.revokedAt) return "none";
      revokeFamily(r.familyId, now);
      return "revoked";
    },
    async promote(operatorId) {
      for (const r of rows)
        if (r.operatorId === operatorId && r.scope === "signup")
          r.scope = "operator";
    },
  };
}

export function memoryEventOutbox(): EventOutbox & { events: AppEvent[] } {
  const events: AppEvent[] = [];
  const pushed = new Set<string>();
  const cursorOf = (n: number) => String(n).padStart(12, "0");
  return {
    events,
    async publish(event, now) {
      const saved = {
        ...event,
        id: cursorOf(events.length + 1),
        at: now.toISOString(),
      } as AppEvent;
      events.push(saved);
      return saved;
    },
    async since(businessId, operatorId, cursor, limit) {
      const last = cursorOf(events.length);
      if (cursor === null) return { events: [], cursor: last };
      const page = events
        .filter(
          (e) =>
            e.id > cursor &&
            e.businessId === businessId &&
            (e.operatorId === undefined || e.operatorId === operatorId),
        )
        .slice(0, limit);
      return { events: page, cursor: page.at(-1)?.id ?? cursor };
    },
    async tail(cursor, limit) {
      if (cursor === null)
        return { events: [], cursor: cursorOf(events.length) };
      const page = events.filter((e) => e.id > cursor).slice(0, limit);
      return { events: page, cursor: page.at(-1)?.id ?? cursor };
    },
    async claimForPush(_now, limit) {
      const page = events.filter((e) => !pushed.has(e.id)).slice(0, limit);
      for (const e of page) pushed.add(e.id);
      return page;
    },
  };
}

export function memoryChatHistory(): ChatHistoryStore & {
  messages: ChatMessage[];
} {
  const messages: ChatMessage[] = [];
  const clients = new Map<string, string>();
  const append: ChatHistoryStore["append"] = async (message) => {
    const saved = {
      ...message,
      id: String(messages.length + 1).padStart(12, "0"),
    };
    messages.push(saved);
    return saved;
  };
  return {
    messages,
    append,
    async appendOnce(message, clientId, now) {
      const key = JSON.stringify([
        message.businessId,
        message.operatorId,
        clientId,
      ]);
      const found = messages.find((m) => m.id === clients.get(key));
      if (found) return { message: found, created: false };
      const saved = await append(message, now);
      clients.set(key, saved.id);
      return { message: saved, created: true };
    },
    async setStatus(businessId, id, status) {
      const found = messages.find(
        (m) => m.id === id && m.businessId === businessId,
      );
      if (found) found.status = status;
    },
    async page(businessId, operatorId, { before, limit }) {
      if (before !== undefined && !/^\d{12}$/.test(before))
        throw new InvalidChatCursor();
      const mine = messages
        .filter(
          (m) =>
            m.businessId === businessId &&
            m.operatorId === operatorId &&
            (before === undefined || m.id < before),
        )
        .reverse();
      const page = mine.slice(0, limit);
      return {
        messages: page,
        next: mine.length > limit ? (page.at(-1)?.id ?? null) : null,
      };
    },
  };
}

export function memoryAppChatQueue(): AppChatQueue & {
  tasks: (AppChatTask & { status: string })[];
} {
  const tasks: (AppChatTask & { status: string })[] = [];
  return {
    tasks,
    async enqueue(task) {
      const id = appChatTaskId(task.historyId);
      if (tasks.some((t) => t.id === id)) return "duplicate";
      tasks.push({ ...task, id, status: "queued" });
      return "queued";
    },
    async claim() {
      const next = tasks.find((t) => t.status === "queued");
      if (!next) return null;
      next.status = "processing";
      const { status: _, ...task } = next;
      return task;
    },
    async finish(id, status) {
      const found = tasks.find((t) => t.id === id && t.status === "processing");
      if (found) found.status = status;
    },
  };
}

/**
 * Planes y memoria del asistente en memoria. Imita las reglas de Mongo: sin
 * id solo el plan vigente más reciente de la operadora se aprueba o rechaza
 * (con id, ese si sigue vigente), cada paso se reclama una vez y un plan nuevo
 * reemplaza a los anteriores de su carril (operadora o «Mover cita» del mismo
 * cobro).
 */
export function memoryAssistantStore(): AssistantStore & {
  plans: PlanRecord[];
} {
  const plans: PlanRecord[] = [];
  const facts: MemoryFact[] = [];
  const chats = new Map<string, { grantId: string; turns: ChatTurn[] }>();
  /** Planes cuyo vencimiento ya se avisó. */
  const watched = new Set<string>();
  const latest = (operatorId: string, now: Date) =>
    plans
      .filter(
        (p) =>
          p.operatorId === operatorId &&
          !p.supersededAt &&
          Date.parse(p.expiresAt) > now.getTime(),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  /** Con id: ese plan si sigue vigente; sin id: el vigente más reciente. */
  const current = (operatorId: string, now: Date, planId?: string) =>
    planId
      ? plans.find(
          (p) =>
            p.id === planId &&
            p.operatorId === operatorId &&
            !p.supersededAt &&
            Date.parse(p.expiresAt) > now.getTime(),
        )
      : latest(operatorId, now);
  const copy = (p: PlanRecord): PlanRecord => structuredClone(p);
  return {
    plans,
    async savePlan(plan) {
      // Como Mongo: el reemplazado guarda la hora del plan que lo reemplazó.
      const at = plan.createdAt;
      const move = (p: { source?: string; steps: PlanRecord["steps"] }) =>
        p.source === "patient"
          ? p.steps.find((s) => s.kind === "move")
          : undefined;
      const mine = move(plan);
      for (const p of plans) {
        const theirs = move(p);
        const sameLane = mine
          ? theirs?.kind === "move" &&
            mine.kind === "move" &&
            theirs.chargeId === mine.chargeId
          : p.source !== "patient";
        if (
          sameLane &&
          p.operatorId === plan.operatorId &&
          p.createdAt <= plan.createdAt &&
          !p.supersededAt
        )
          p.supersededAt = at;
      }
      plans.push({
        ...structuredClone(plan),
        source: plan.source ?? "assistant",
        pending: plan.steps.map((s) => s.n),
        approved: [],
        results: [],
        queued: [],
      });
    },
    async pendingPlan(operatorId, now) {
      const p = latest(operatorId, now);
      return p ? p.steps.filter((s) => p.pending.includes(s.n)) : [];
    },
    async claimPlanSteps(operatorId, selection, now, options = {}) {
      const p = current(operatorId, now, options.planId);
      if (!p) return [];
      const take = p.pending.filter(
        (n) => selection === "all" || selection.includes(n),
      );
      if (take.length === 0) return [];
      p.pending = p.pending.filter((n) => !take.includes(n));
      p.approved = [...new Set([...p.approved, ...take])].sort((a, b) => a - b);
      if (options.queue) p.queued = [...p.queued, ...take];
      return p.steps.filter((s) => take.includes(s.n));
    },
    async rejectPlan(operatorId, now, options = {}) {
      const p = current(operatorId, now, options.planId);
      if (!p) return 0;
      const count = p.pending.length;
      if (count === 0) return 0;
      p.pending = [];
      p.rejectedAt = now.toISOString();
      return count;
    },
    async getPlan(id) {
      const p = plans.find((x) => x.id === id);
      return p ? copy(p) : null;
    },
    async listPlans(operatorId, filter, now) {
      const status = (p: PlanRecord) => {
        const open =
          !p.rejectedAt &&
          !p.supersededAt &&
          Date.parse(p.expiresAt) > now.getTime() &&
          p.pending.length > 0;
        if (open) return "pending";
        if (p.approved.length > 0) return "done";
        return p.rejectedAt ? "rejected" : "expired";
      };
      return plans
        .filter(
          (p) =>
            p.operatorId === operatorId &&
            (!filter.status || status(p) === filter.status) &&
            (!filter.before ||
              p.createdAt < filter.before.createdAt ||
              (p.createdAt === filter.before.createdAt &&
                p.id > filter.before.id)),
        )
        .sort(
          (a, b) =>
            b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
        )
        .slice(0, filter.limit)
        .map(copy);
    },
    async recordPlanResults(operatorId, results, planId) {
      const p = planId
        ? plans.find((x) => x.id === planId && x.operatorId === operatorId)
        : plans
            .filter(
              (x) =>
                x.operatorId === operatorId &&
                results.every((r) => x.approved.includes(r.n)),
            )
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (!p) return;
      p.results = [
        ...p.results.filter((r) => !results.some((x) => x.n === r.n)),
        ...results,
      ].sort((a, b) => a.n - b.n);
    },
    async claimPlanExecution() {
      const p = plans.find((x) => x.queued.length > 0);
      if (!p) return null;
      const ns = p.queued;
      p.queued = [];
      return {
        planId: p.id,
        operatorId: p.operatorId,
        steps: p.steps.filter((s) => ns.includes(s.n)),
      };
    },
    async claimExpiredPlans(now, limit) {
      const out: PlanRecord[] = [];
      for (const p of plans) {
        if (out.length >= limit) break;
        if (watched.has(p.id) || Date.parse(p.expiresAt) > now.getTime())
          continue;
        watched.add(p.id);
        if (p.approved.length === 0 && !p.rejectedAt) out.push(copy(p));
      }
      return out;
    },
    async conversation(operatorId, grantId) {
      const chat = chats.get(operatorId);
      return chat && chat.grantId === grantId ? chat.turns : [];
    },
    async appendConversation(operatorId, grantId, turns) {
      const chat = chats.get(operatorId);
      const kept = chat && chat.grantId === grantId ? chat.turns : [];
      chats.set(operatorId, { grantId, turns: [...kept, ...turns].slice(-8) });
    },
    async remember(fact, approvedBy, now) {
      facts.push({ ...fact, approvedBy, approvedAt: now.toISOString() });
      return "saved";
    },
    async recall(subject) {
      return facts.filter((f) => !subject || f.subject === subject);
    },
    async forget(id) {
      const i = facts.findIndex((f) => f.id === id);
      if (i < 0) return false;
      facts.splice(i, 1);
      return true;
    },
  };
}

/**
 * Cobros y pacientes en memoria: solo lo que usan la API v1 y los planes
 * (pacientes, borradores, consulta, lista paginada, aprobar y cancelar).
 */
export function memoryPayments(
  patients: Patient[] = [],
  charges: Charge[] = [],
): PaymentStore & { charges: Charge[]; patientRows: Patient[] } {
  const patientRows = [...patients];
  const unsupported = () => {
    throw new Error("memoryPayments: no implementado");
  };
  const local = (iso: string) => iso.slice(0, 10);
  const store = {
    charges,
    patientRows,
    async savePatient(patient: Patient) {
      const i = patientRows.findIndex((p) => p.phone === patient.phone);
      if (i >= 0) patientRows[i] = patient;
      else patientRows.push(patient);
    },
    async patients(query: string) {
      const q = query.trim().toLowerCase();
      return patientRows.filter(
        (p) => p.phone === q || p.alias.toLowerCase() === q,
      );
    },
    async allPatients(limit: number) {
      return patientRows.slice(0, limit);
    },
    async draft(charge: Charge) {
      if (!charges.some((c) => c.id === charge.id)) charges.push(charge);
    },
    async get(id: string) {
      return charges.find((c) => c.id === id) ?? null;
    },
    async list(o: ChargeListOptions) {
      return charges
        .filter(
          (c) =>
            (!o.day || local(c.appointmentAt) === o.day) &&
            (!o.from || local(c.appointmentAt) >= o.from) &&
            (!o.to || local(c.appointmentAt) <= o.to) &&
            (!o.phone || c.patient.phone === o.phone) &&
            (!o.status || c.status === o.status) &&
            (!o.after ||
              c.appointmentAt < o.after.appointmentAt ||
              (c.appointmentAt === o.after.appointmentAt && c.id > o.after.id)),
        )
        .sort(
          (a, b) =>
            b.appointmentAt.localeCompare(a.appointmentAt) ||
            a.id.localeCompare(b.id),
        )
        .slice(0, o.limit ?? 100);
    },
    async approve(id: string, operatorId: string, now: Date) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.operatorId === operatorId &&
          x.status === "draft" &&
          Date.parse(x.draftExpiresAt) > now.getTime(),
      );
      if (!c) return null;
      c.status = "sending";
      c.approvedAt = now.toISOString();
      c.expiresAt = new Date(now.getTime() + 600_000).toISOString();
      return { ...c };
    },
    // Como Mongo (D24): sin pagar, de esa operadora; cierra el flujo.
    async cancel(id: string, operatorId: string) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.operatorId === operatorId &&
          (CANCELLABLE_STATUSES as readonly string[]).includes(x.status),
      );
      if (!c) return false;
      c.status = "cancelled";
      c.attendance = "cancelled";
      if (c.flow) {
        const { offerPending: _p, slots: _s, ...flow } = c.flow;
        c.flow = { ...flow, step: "closed" };
      }
      return true;
    },
    async offer(id: string, operatorId: string, now: Date) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.operatorId === operatorId &&
          x.status === "draft" &&
          Date.parse(x.draftExpiresAt) > now.getTime(),
      );
      if (!c) return null;
      c.status = "offered";
      c.flow = { step: "offer", updatedAt: now.toISOString() };
      return structuredClone(c);
    },
    async markOfferPending(id: string, pending: boolean, now: Date) {
      const c = charges.find((x) => x.id === id);
      if (!c?.flow) return false;
      if (pending) {
        if (c.status !== "offered" || c.flow.step !== "offer") return false;
        c.flow = {
          ...c.flow,
          offerPending: true,
          updatedAt: now.toISOString(),
        };
        return true;
      }
      if (!c.flow.offerPending) return false;
      const { offerPending: _p, ...flow } = c.flow;
      c.flow = flow;
      return true;
    },
    async pendingOffers(now: Date) {
      return charges
        .filter(
          (c) =>
            c.status === "offered" &&
            c.flow?.step === "offer" &&
            c.flow.offerPending === true &&
            c.attendance !== "cancelled" &&
            Date.parse(c.appointmentAt) > now.getTime(),
        )
        .sort(
          (a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt),
        )
        .map((c) => structuredClone(c));
    },
    async activeFlow(phone: string) {
      const open = charges
        .filter(
          (c) =>
            c.patient.phone === phone && c.flow && c.flow.step !== "closed",
        )
        .sort((a, b) =>
          (b.flow?.updatedAt ?? "").localeCompare(a.flow?.updatedAt ?? ""),
        );
      return open[0] ? structuredClone(open[0]) : null;
    },
    async advanceFlow(
      id: string,
      from: string,
      change: {
        step: NonNullable<Charge["flow"]>["step"];
        amountMinor?: number;
        payMethod?: Charge["payMethod"];
        payPhone?: string;
        slots?: string[];
        confirmed?: NonNullable<Charge["flow"]>["confirmed"];
      },
      now: Date,
    ) {
      const c = charges.find((x) => x.id === id && x.flow?.step === from);
      if (!c?.flow) return false;
      const { offerPending: _p, ...flow } = c.flow;
      // Como Mongo: también los horarios ofrecidos y la respuesta.
      c.flow = {
        ...flow,
        step: change.step,
        updatedAt: now.toISOString(),
        ...(change.slots ? { slots: change.slots } : {}),
        ...(change.confirmed ? { confirmed: change.confirmed } : {}),
      };
      // Como Mongo: el monto y el medio que eligió el paciente.
      if (change.amountMinor !== undefined) c.amountMinor = change.amountMinor;
      if (change.payMethod) c.payMethod = change.payMethod;
      if (change.payPhone) c.payPhone = change.payPhone;
      return true;
    },
    async scheduleReminder(id: string, at: string) {
      const c = charges.find(
        (x) => x.id === id && x.status === "pending" && !x.reminderState,
      );
      if (!c) return false;
      c.reminderAt = at;
      c.reminderState = "queued";
      return true;
    },
    async creationResult(
      id: string,
      result: { status: string; transactionId?: string; qrId?: string },
    ) {
      const c = charges.find((x) => x.id === id && x.status === "sending");
      if (!c) return;
      c.status =
        result.status === "accepted"
          ? "pending"
          : (result.status as Charge["status"]);
      // Como Mongo: guarda el id de la solicitud (push) o el IDC (QR).
      if (result.transactionId) c.transactionId = result.transactionId;
      if (result.qrId) c.codiId = result.qrId;
    },
    // Como Mongo: unknown cuya solicitud venció hace más del margen → expired.
    async expireUncertain(now: Date) {
      const limit = now.getTime() - UNCERTAIN_GRACE_MS;
      const due = charges.filter(
        (c) =>
          c.status === "unknown" &&
          c.expiresAt !== undefined &&
          Date.parse(c.expiresAt) < limit,
      );
      for (const c of due) c.status = "expired";
      return due.map((c) => structuredClone(c));
    },
    // Como Mongo: offered en `waiting` → sending con 10 min de vigencia.
    async startPayment(id: string, now: Date) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.status === "offered" &&
          x.flow?.step === "waiting" &&
          x.amountMinor > 0,
      );
      if (!c) return null;
      c.status = "sending";
      c.approvedAt = now.toISOString();
      c.expiresAt = new Date(now.getTime() + 600_000).toISOString();
      return structuredClone(c);
    },
    // Como Mongo (D29): avisos de la solicitud CoDi en curso.
    async codiNotices(now: Date) {
      const t = now.getTime();
      return charges
        .filter((c) => {
          const expires = c.expiresAt ? Date.parse(c.expiresAt) : Number.NaN;
          return (
            c.flow?.step === "waiting" &&
            (c.status === "pending" || c.status === "expired") &&
            expires <= t + 3 * 60_000 &&
            expires > t - 2 * 3_600_000 &&
            c.flow.codi?.later !== true &&
            !c.flow.codi?.nudgedAt
          );
        })
        .map((c) => structuredClone(c));
    },
    async claimCodiNotice(
      id: string,
      kind: "warnedAt" | "expiredAt" | "nudgedAt",
      expiresAt: string,
      now: Date,
    ) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.flow?.step === "waiting" &&
          (x.status === "pending" || x.status === "expired") &&
          x.expiresAt === expiresAt,
      );
      if (!c?.flow || c.flow.codi?.[kind] || c.flow.codi?.later) return false;
      c.flow = {
        ...c.flow,
        codi: { ...c.flow.codi, [kind]: now.toISOString() },
      };
      return true;
    },
    async stopCodiNotices(id: string) {
      const c = charges.find((x) => x.id === id);
      if (!c?.flow || c.flow.codi?.later) return false;
      c.flow = { ...c.flow, codi: { ...c.flow.codi, later: true } };
      return true;
    },
    async restartCodi(id: string, expiresAt: string, now: Date) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.flow?.step === "waiting" &&
          (x.status === "pending" || x.status === "expired") &&
          x.expiresAt === expiresAt &&
          Boolean(x.flow.codi?.expiredAt) &&
          !x.flow.codi?.later &&
          (x.flow.codi?.retries ?? 0) < 2,
      );
      if (!c?.flow) return null;
      c.status = "sending";
      c.expiresAt = new Date(now.getTime() + 600_000).toISOString();
      c.flow = {
        ...c.flow,
        updatedAt: now.toISOString(),
        codi: { retries: (c.flow.codi?.retries ?? 0) + 1 },
      };
      delete c.transactionId;
      delete c.codiId;
      return structuredClone(c);
    },
    // Como Mongo (D33): push rechazado → el cliente elige QR u otro celular.
    async reopenRejectedCodi(id: string, now: Date) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.status === "rejected" &&
          x.flow?.step === "waiting" &&
          x.payMethod !== "qr" &&
          !x.transactionId &&
          !x.codiId &&
          (x.flow.codi?.retries ?? 0) < 2,
      );
      if (!c?.flow) return null;
      c.status = "offered";
      c.flow = {
        ...c.flow,
        step: "method",
        updatedAt: now.toISOString(),
        codi: { retries: (c.flow.codi?.retries ?? 0) + 1 },
      };
      delete c.expiresAt;
      return structuredClone(c);
    },
    // Como Mongo (D30): invitaciones sin contestar de las próximas 24 h.
    async unconfirmedDue(now: Date) {
      const t = now.getTime();
      return charges
        .filter((c) => {
          const at = Date.parse(c.appointmentAt);
          return (
            c.status === "offered" &&
            c.flow?.step === "offer" &&
            c.flow.confirmed !== "yes" &&
            c.attendance !== "cancelled" &&
            at > t &&
            at - t <= 24 * 3_600_000
          );
        })
        .sort(
          (a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt),
        )
        .map((c) => structuredClone(c));
    },
    async claimUnconfirmed(
      id: string,
      notice: NonNullable<NonNullable<Charge["flow"]>["unconfirmed"]>,
      now: Date,
    ) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.status === "offered" &&
          x.flow?.step === "offer" &&
          x.flow.confirmed !== "yes" &&
          x.attendance !== "cancelled" &&
          x.appointmentAt === notice.appointmentAt,
      );
      if (
        !c?.flow ||
        c.flow.unconfirmed?.appointmentAt === notice.appointmentAt
      )
        return false;
      c.flow = {
        ...c.flow,
        unconfirmed: notice,
        ...(notice.remindedAt ? { updatedAt: now.toISOString() } : {}),
      };
      return true;
    },
    async markReoffered(id: string, now: Date) {
      const c = charges.find(
        (x) =>
          x.id === id && x.status === "offered" && x.flow?.step === "offer",
      );
      if (!c?.flow) return false;
      c.flow = { ...c.flow, reofferedAt: now.toISOString() };
      return true;
    },
    async markOffered(id: string, now: Date) {
      const c = charges.find(
        (x) =>
          x.id === id && x.status === "offered" && x.flow?.step === "offer",
      );
      if (!c?.flow) return false;
      c.flow = { ...c.flow, offeredAt: now.toISOString() };
      return true;
    },
    async optOut(phone: string) {
      for (const [i, p] of patientRows.entries())
        if (p.phone === phone)
          patientRows[i] = { ...p, consent: false, reminders: false };
    },
    // Como Mongo: solo una cita en `moving` y sin cancelar.
    async reschedule(id: string, at: string, now: Date) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.flow?.step === "moving" &&
          x.attendance !== "cancelled",
      );
      if (!c?.flow) return null;
      c.appointmentAt = at;
      c.attendance = "scheduled";
      c.flow = {
        step:
          c.status === "verified"
            ? "paid"
            : c.status === "offered"
              ? "offer"
              : "waiting",
        updatedAt: now.toISOString(),
        reminded: false,
        // D39: sin pagar, elegir el horario ya es confirmar.
        ...(c.status === "offered" ? { confirmed: "yes" as const } : {}),
        // Como Mongo: los avisos del cobro CoDi (D29) se conservan.
        ...(c.flow.codi ? { codi: c.flow.codi } : {}),
      };
      return { ...c };
    },
    // Como Mongo: misma condición y mismo paso de llegada (D17).
    async moveByOperator(
      id: string,
      operatorId: string,
      at: string,
      now: Date,
    ) {
      const c = charges.find(
        (x) =>
          x.id === id &&
          x.operatorId === operatorId &&
          x.attendance === "scheduled" &&
          OPERATOR_MOVE_STATUSES.includes(x.status),
      );
      if (!c) return null;
      const step = stepAfterOperatorMove(c);
      c.appointmentAt = at;
      if (c.flow && step) {
        const { slots: _s, confirmed: _c, ...flow } = c.flow;
        c.flow = {
          ...flow,
          step,
          updatedAt: now.toISOString(),
          reminded: false,
        };
      }
      return structuredClone(c);
    },
    // Como Mongo: pagadas, con flujo y sin recordatorio, de las próximas 24 h.
    async confirmations(now: Date) {
      return charges
        .filter((c) => {
          const ms = Date.parse(c.appointmentAt) - now.getTime();
          return (
            c.status === "verified" &&
            c.attendance === "scheduled" &&
            c.flow !== undefined &&
            c.flow.reminded !== true &&
            ms > 0 &&
            ms <= 24 * 3_600_000
          );
        })
        .slice(0, 10)
        .map((c) => ({ ...c }));
    },
    // Como Mongo (D36): una respuesta a «ya pagué» cada 10 min.
    async claimPaidAck(id: string, now: Date) {
      const c = charges.find((x) => x.id === id);
      if (!c?.flow) return false;
      const last = c.flow.paidClaimAt
        ? Date.parse(c.flow.paidClaimAt)
        : Number.NaN;
      if (Number.isFinite(last) && now.getTime() - last < 600_000) return false;
      c.flow = { ...c.flow, paidClaimAt: now.toISOString() };
      return true;
    },
    // Como Mongo (D36): pagado y sin recordatorio; el paso no cambia.
    async confirmByPayment(id: string) {
      const c = charges.find((x) => x.id === id);
      if (c?.status !== "verified" || !c.flow || c.flow.reminded === true)
        return false;
      c.flow = { ...c.flow, reminded: true, confirmed: "yes" };
      return true;
    },
    async attendance(id: string, value: Charge["attendance"]) {
      const c = charges.find((x) => x.id === id);
      if (!c) return false;
      c.attendance = value;
      return true;
    },
    // Como Mongo (D37): confirmadas sin evento (o reintentables), cita desde
    // hace 24 h, más próxima primero.
    async calendarDue(now: Date) {
      return charges
        .filter(
          (c) =>
            calendarClaimable(c, c.appointmentAt, now) &&
            calendarRecent(c, now) &&
            Date.parse(c.appointmentAt) >= now.getTime() - CALENDAR_PAST_MS,
        )
        .sort(
          (a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt),
        )
        .slice(0, 10)
        .map((c) => structuredClone(c));
    },
    async claimCalendarEvent(
      id: string,
      appointmentAt: string,
      now: Date,
      options?: { moved?: boolean },
    ) {
      const c = charges.find((x) => x.id === id);
      if (!c || !calendarClaimable(c, appointmentAt, now, options?.moved))
        return false;
      const attempts =
        c.calendar?.appointmentAt === appointmentAt
          ? c.calendar.attempts + 1
          : 1;
      c.calendar = {
        state: "claimed",
        appointmentAt,
        at: now.toISOString(),
        attempts,
      };
      return true;
    },
    async finishCalendarEvent(
      id: string,
      result:
        | { state: "created"; eventId?: string; tag?: "pagada" | "confirmada" }
        | { state: "failed" }
        | { state: "skipped" },
      now: Date,
    ) {
      const c = charges.find((x) => x.id === id);
      if (c?.calendar?.state !== "claimed") return false;
      c.calendar = { ...c.calendar, ...result, at: now.toISOString() };
      return true;
    },
    // Como Mongo (D34): «Van X de N» de los cobros con cita hoy en CDMX.
    async dayTally(now: Date) {
      return dayTallyCounts(charges, now);
    },
  };
  return new Proxy(store, {
    // `then` y símbolos: que `await store` no lo confunda con una promesa.
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : key === "then" || typeof key === "symbol"
          ? undefined
          : unsupported,
  }) as unknown as PaymentStore & { charges: Charge[]; patientRows: Patient[] };
}

/** Pedidos de cobro (cancelar) en memoria: el api encola y el worker ejecuta. */
export function memoryChargeRequests(): ChargeRequestQueue &
  ChargeRequestWorker & { requests: ChargeRequest[] } {
  const requests: ChargeRequest[] = [];
  let next = 0;
  return {
    requests,
    async enqueueCancel({ chargeId, operatorId, now }) {
      const open = requests.find(
        (r) =>
          r.chargeId === chargeId &&
          r.operatorId === operatorId &&
          r.status !== "done",
      );
      if (open) return { ...open };
      const request: ChargeRequest = {
        id: `req-${++next}`,
        kind: "cancel",
        chargeId,
        operatorId,
        status: "queued",
        createdAt: now.toISOString(),
      };
      requests.push(request);
      return { ...request };
    },
    async get(id) {
      const found = requests.find((r) => r.id === id);
      return found ? { ...found } : null;
    },
    async claim() {
      const found = requests.find((r) => r.status === "queued");
      if (!found) return null;
      found.status = "processing";
      return { ...found };
    },
    async finish(id, result) {
      const found = requests.find((r) => r.id === id);
      if (found) {
        found.status = "done";
        found.result = result;
      }
    },
  };
}

/**
 * Solicitudes OAuth y conexiones de un consultorio, con las mismas
 * transiciones de un uso que `oauth_requests` en Mongo (issued → started →
 * done, o started → returned → done con bearer).
 */
export function memoryConnectionStore(): ConnectionStore &
  ConnectionCloseQueue &
  ConnectionReturnStore & {
    requests: {
      tokenHash: string;
      operatorId: string;
      provider: ConnectionProvider;
      status: "issued" | "started" | "returned" | "done";
      expiresAt: Date;
      stateHash?: string;
      bindingHash?: string;
      verifier?: string;
      sessionId?: string;
      returnTo?: AppConnectReturn;
      ticketHash?: string;
      code?: SealedCode;
    }[];
    connections: Map<ConnectionProvider, StoredConnection>;
  } {
  type Req = ReturnType<typeof memoryConnectionStore>["requests"][number];
  const requests: Req[] = [];
  const connections = new Map<ConnectionProvider, StoredConnection>();
  const closing = new Map<ConnectionProvider, string>();
  return {
    requests,
    connections,
    async issue(r) {
      requests.push({ ...r, status: "issued" });
    },
    async start(tokenHash, operatorId, pending, now) {
      const r = requests.find(
        (x) =>
          x.tokenHash === tokenHash &&
          x.operatorId === operatorId &&
          x.status === "issued" &&
          x.expiresAt > now,
      );
      if (!r) return null;
      Object.assign(r, pending, { status: "started" });
      return { provider: r.provider };
    },
    async capture(stateHash, outcome, now) {
      const r = requests.find(
        (x) => x.stateHash === stateHash && x.returnTo !== undefined,
      );
      if (!r?.returnTo) return null;
      if (r.status !== "started" || r.expiresAt <= now)
        return {
          provider: r.provider,
          returnTo: r.returnTo,
          result: "expired",
        };
      if (outcome === "denied") {
        r.status = "done";
        delete r.verifier;
        return { provider: r.provider, returnTo: r.returnTo, result: "denied" };
      }
      Object.assign(r, {
        status: "returned",
        ticketHash: outcome.ticketHash,
        code: outcome.code,
        expiresAt: outcome.expiresAt,
      });
      return { provider: r.provider, returnTo: r.returnTo, result: "captured" };
    },
    async redeem(q, now) {
      const r = requests.find(
        (x) =>
          x.stateHash === q.stateHash &&
          x.ticketHash === q.ticketHash &&
          x.bindingHash === q.bindingHash &&
          x.operatorId === q.operatorId &&
          x.sessionId === q.sessionId &&
          x.provider === q.provider &&
          x.status === "returned" &&
          x.expiresAt > now,
      );
      if (!r?.verifier || !r.code) return null;
      const out = { verifier: r.verifier, code: r.code };
      r.status = "done";
      delete r.verifier;
      delete r.code;
      return out;
    },
    async save(c) {
      connections.set(c.provider, structuredClone(c));
    },
    async get(provider) {
      const c = connections.get(provider);
      return c
        ? {
            ...structuredClone(c),
            ...(closing.has(provider) ? { closing: true } : {}),
          }
        : null;
    },
    async rotate(provider, refreshToken) {
      const c = connections.get(provider);
      if (c?.status === "active") c.refreshToken = refreshToken;
    },
    async close(provider, status) {
      const c = connections.get(provider);
      if (c?.status !== "active") return false;
      const { refreshToken: _token, ...rest } = c;
      connections.set(provider, { ...rest, status });
      closing.delete(provider);
      return true;
    },
    async requestClose(provider, by) {
      if (connections.get(provider)?.status !== "active") return false;
      closing.set(provider, by);
      return true;
    },
    async pendingClose() {
      return [...closing].map(([provider, by]) => ({ provider, by }));
    },
    async list() {
      return [...connections.values()].map(({ refreshToken: _t, ...c }) => ({
        ...c,
        ...(closing.has(c.provider) ? { closing: true } : {}),
      }));
    },
  };
}
