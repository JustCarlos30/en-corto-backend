import type {
  AssistantPlan,
  AssistantStore,
  ChatTurn,
  PlanListFilter,
  PlanMissing,
  PlanRecord,
  PlanSource,
  PlanStep,
  PlanStepResult,
  TestMode,
} from "@encorto/application";
import {
  CONVERSATION_MS,
  CONVERSATION_TURNS,
  TURN_CHARS,
} from "@encorto/application";
import type { Db, Filter } from "mongodb";
import { memoryIndexes, memoryStore } from "./memory.js";

export { MEMORY_LIMIT } from "./memory.js";

type Scope = { businessId: string; mode: TestMode };
type PlanDoc = Scope & {
  _id: string;
  id: string;
  operatorId: string;
  steps: PlanStep[];
  pending: number[];
  createdAt: Date;
  expiresAt: Date;
  purgeAt: Date;
  // Campos de la API v1; los planes guardados antes no los tienen.
  source?: PlanSource;
  missing?: PlanMissing[];
  /** Pasos reclamados al aprobar (WhatsApp o app). */
  approved?: number[];
  /** Aprobados desde la app que esperan al worker. */
  queued?: number[];
  results?: PlanStepResult[];
  rejectedAt?: Date;
  supersededAt?: Date;
  /** Sondeo del worker: solo planes con algo en cola. */
  queuedAt?: Date;
  /** Aviso `plan.updated` de vencimiento pendiente (se quita al avisar). */
  expiryWatch?: Date;
};

/** Cobro del «Mover cita» que pidió un paciente; undefined en otro plan. */
function patientMoveCharge(plan: AssistantPlan): string | undefined {
  if (plan.source !== "patient") return undefined;
  const step = plan.steps.find((s) => s.kind === "move");
  return step?.kind === "move" ? step.chargeId : undefined;
}

/** Documento → plan con su historia (los planes viejos no tienen campos v1). */
function toRecord(doc: PlanDoc): PlanRecord {
  return {
    id: doc.id,
    operatorId: doc.operatorId,
    createdAt: doc.createdAt.toISOString(),
    expiresAt: doc.expiresAt.toISOString(),
    steps: doc.steps,
    source: doc.source ?? "assistant",
    ...(doc.missing && doc.missing.length > 0 ? { missing: doc.missing } : {}),
    pending: doc.pending,
    approved: [...(doc.approved ?? [])].sort((a, b) => a - b),
    results: [...(doc.results ?? [])].sort((a, b) => a.n - b.n),
    queued: doc.queued ?? [],
    ...(doc.rejectedAt ? { rejectedAt: doc.rejectedAt.toISOString() } : {}),
    ...(doc.supersededAt
      ? { supersededAt: doc.supersededAt.toISOString() }
      : {}),
  };
}

/** Filtro por estado como lo ve la app (mismas reglas que `appPlanStatus`). */
function statusFilter(
  status: PlanListFilter["status"],
  now: Date,
): Filter<PlanDoc> {
  const open: Filter<PlanDoc> = {
    rejectedAt: { $exists: false },
    supersededAt: { $exists: false },
    expiresAt: { $gt: now },
    "pending.0": { $exists: true },
  };
  switch (status) {
    case undefined:
      return {};
    case "pending":
      return open;
    case "done":
      return { "approved.0": { $exists: true }, $nor: [open] };
    case "rejected":
      return {
        "approved.0": { $exists: false },
        rejectedAt: { $exists: true },
      };
    case "expired":
      return {
        "approved.0": { $exists: false },
        rejectedAt: { $exists: false },
        $nor: [open],
      };
  }
}
type ConversationDoc = Scope & {
  _id: string;
  operatorId: string;
  grantId: string;
  turns: ChatTurn[];
  expiresAt: Date;
};

const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };

export async function openAssistantStore(
  db: Db,
  scope: Scope,
): Promise<AssistantStore> {
  const plans = db.collection<PlanDoc>("assistant_plans");
  const conversations = db.collection<ConversationDoc>(
    "assistant_conversations",
  );
  const key = (id: string) =>
    JSON.stringify([scope.businessId, scope.mode, id]);
  await Promise.all([
    plans.createIndex({
      businessId: 1,
      mode: 1,
      operatorId: 1,
      createdAt: -1,
    }),
    // La conversación se borra sola 30 minutos después del último turno.
    conversations.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    // Un plan vale 10 minutos; se purga un día después.
    plans.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
    // El worker busca aprobaciones de la app en cola (pocas: índice parcial).
    plans.createIndex(
      { businessId: 1, mode: 1, queuedAt: 1 },
      { partialFilterExpression: { queuedAt: { $type: "date" } } },
    ),
    // Vencimientos por avisar (`plan.updated`): índice parcial, pocos.
    plans.createIndex(
      { businessId: 1, mode: 1, expiryWatch: 1 },
      { partialFilterExpression: { expiryWatch: { $type: "date" } } },
    ),
    memoryIndexes(db),
  ]);
  const memory = memoryStore(db, scope, 20);
  /**
   * Plan que se puede aprobar o rechazar: con `planId`, ese (vigente y sin
   * reemplazar); sin él, el vigente más reciente de la operadora.
   */
  const currentPlan = (operatorId: string, now: Date, planId?: string) =>
    plans.findOne(
      {
        ...scope,
        operatorId,
        ...(planId ? { _id: key(planId) } : {}),
        expiresAt: { $gt: now },
        // Reemplazado por uno más nuevo (aunque tenga la misma hora).
        supersededAt: { $exists: false },
      },
      { sort: { createdAt: -1 }, projection: { _id: 1, id: 1 } },
    );
  return {
    ...memory,
    async savePlan(plan: AssistantPlan) {
      const createdAt = new Date(plan.createdAt);
      const expiresAt = new Date(plan.expiresAt);
      await plans.insertOne(
        {
          ...scope,
          _id: key(plan.id),
          id: plan.id,
          operatorId: plan.operatorId,
          steps: plan.steps,
          pending: plan.steps.map((s) => s.n),
          createdAt,
          expiresAt,
          purgeAt: new Date(expiresAt.getTime() + 86_400_000),
          source: plan.source ?? "assistant",
          ...(plan.missing && plan.missing.length > 0
            ? { missing: plan.missing }
            : {}),
          approved: [],
          queued: [],
          results: [],
          expiryWatch: expiresAt,
        },
        options,
      );
      // Un plan nuevo reemplaza a los anteriores de su mismo carril: los de
      // la operadora (asistente o app) entre sí, y el «Mover cita» de un
      // paciente solo al anterior de ese mismo cobro. Así el cambio que pide
      // un paciente no tira el plan que ella estaba revisando, ni al revés.
      const move = patientMoveCharge(plan);
      await plans.updateMany(
        {
          ...scope,
          operatorId: plan.operatorId,
          _id: { $ne: key(plan.id) },
          createdAt: { $lte: createdAt },
          supersededAt: { $exists: false },
          ...(move
            ? {
                source: "patient",
                steps: { $elemMatch: { kind: "move", chargeId: move } },
              }
            : { source: { $ne: "patient" } }),
        },
        { $set: { supersededAt: createdAt } },
        options,
      );
    },
    async pendingPlan(operatorId, now) {
      const latest = await plans.findOne(
        {
          ...scope,
          operatorId,
          expiresAt: { $gt: now },
          // Reemplazado por uno más nuevo (aunque tenga la misma hora).
          supersededAt: { $exists: false },
        },
        { sort: { createdAt: -1 } },
      );
      return latest
        ? latest.steps.filter((s) => latest.pending.includes(s.n))
        : [];
    },
    async claimPlanSteps(operatorId, selection, now, claim = {}) {
      // Sin id (el «Sí» de WhatsApp): solo el plan vigente más reciente; uno
      // anterior no se aprueba por accidente con un «Aprobar todo» posterior.
      // Con id (la app): ese plan, si sigue vigente y sin reemplazar.
      const latest = await currentPlan(operatorId, now, claim.planId);
      if (!latest) return [];
      const wanted =
        selection === "all" ? { $exists: true, $ne: [] } : { $in: selection };
      // Pipeline: dentro de un $set, `$pending` es el valor previo, así que
      // lo reclamado pasa de pending a approved (y a la cola) en un paso.
      const taken =
        selection === "all"
          ? "$pending"
          : { $setIntersection: ["$pending", selection] };
      const before = await plans.findOneAndUpdate(
        { _id: latest._id, ...scope, operatorId, pending: wanted },
        [
          {
            $set: {
              pending:
                selection === "all"
                  ? []
                  : { $setDifference: ["$pending", selection] },
              approved: {
                $setUnion: [{ $ifNull: ["$approved", []] }, taken],
              },
              ...(claim.queue
                ? {
                    queued: {
                      $setUnion: [{ $ifNull: ["$queued", []] }, taken],
                    },
                    queuedAt: now,
                  }
                : {}),
            },
          },
        ],
        { returnDocument: "before", includeResultMetadata: false, ...options },
      );
      if (!before) return [];
      return before.steps.filter(
        (s) =>
          before.pending.includes(s.n) &&
          (selection === "all" || selection.includes(s.n)),
      );
    },
    async rejectPlan(operatorId, now, reject = {}) {
      const latest = await currentPlan(operatorId, now, reject.planId);
      if (!latest) return 0;
      const before = await plans.findOneAndUpdate(
        {
          _id: latest._id,
          ...scope,
          operatorId,
          pending: { $exists: true, $ne: [] },
        },
        { $set: { pending: [], rejectedAt: now } },
        { returnDocument: "before", includeResultMetadata: false, ...options },
      );
      return before?.pending.length ?? 0;
    },
    async getPlan(id) {
      const doc = await plans.findOne({ _id: key(id), ...scope });
      return doc ? toRecord(doc) : null;
    },
    async listPlans(operatorId, filter, now) {
      const before = filter.before
        ? {
            $or: [
              { createdAt: { $lt: new Date(filter.before.createdAt) } },
              {
                createdAt: new Date(filter.before.createdAt),
                id: { $gt: filter.before.id },
              },
            ],
          }
        : {};
      const docs = await plans
        .find({
          $and: [
            { ...scope, operatorId },
            statusFilter(filter.status, now),
            before,
          ],
        })
        .sort({ createdAt: -1, id: 1 })
        .limit(Math.max(1, Math.min(filter.limit, 201)))
        .toArray();
      return docs.map(toRecord);
    },
    async recordPlanResults(operatorId, results, planId) {
      if (results.length === 0) return;
      const ns = results.map((r) => r.n);
      const target = planId
        ? { _id: key(planId) }
        : await plans.findOne(
            { ...scope, operatorId, approved: { $all: ns } },
            { sort: { createdAt: -1 }, projection: { _id: 1 } },
          );
      if (!target) return;
      // Reemplaza resultados previos del mismo paso (no debería haberlos).
      await plans.updateOne(
        { _id: target._id, ...scope, operatorId },
        [
          {
            $set: {
              results: {
                $concatArrays: [
                  {
                    $filter: {
                      input: { $ifNull: ["$results", []] },
                      cond: { $not: [{ $in: ["$$this.n", ns] }] },
                    },
                  },
                  { $literal: results },
                ],
              },
            },
          },
        ],
        options,
      );
    },
    async claimPlanExecution() {
      const before = await plans.findOneAndUpdate(
        {
          ...scope,
          queuedAt: { $type: "date" },
          "queued.0": { $exists: true },
        },
        { $set: { queued: [] }, $unset: { queuedAt: "" } },
        {
          sort: { queuedAt: 1 },
          returnDocument: "before",
          includeResultMetadata: false,
          ...options,
        },
      );
      if (!before) return null;
      const queued = before.queued ?? [];
      return {
        planId: before.id,
        operatorId: before.operatorId,
        steps: before.steps.filter((s) => queued.includes(s.n)),
      };
    },
    async claimExpiredPlans(now, limit) {
      const expired: PlanRecord[] = [];
      for (let i = 0; i < limit; i++) {
        const doc = await plans.findOneAndUpdate(
          { ...scope, expiryWatch: { $lte: now } },
          { $unset: { expiryWatch: "" } },
          {
            sort: { expiryWatch: 1 },
            returnDocument: "after",
            includeResultMetadata: false,
            ...options,
          },
        );
        if (!doc) break;
        // Solo los que vencieron sin aprobar ni rechazar nada.
        if ((doc.approved ?? []).length === 0 && !doc.rejectedAt)
          expired.push(toRecord(doc));
      }
      return expired;
    },
    async conversation(operatorId, grantId, now) {
      const doc = await conversations.findOne({
        _id: key(`chat:${operatorId}`),
        ...scope,
        grantId,
        expiresAt: { $gt: now },
      });
      return doc?.turns ?? [];
    },
    async appendConversation(operatorId, grantId, turns, now) {
      const clean = turns.map((t) => ({
        role: t.role,
        text: t.text.slice(0, TURN_CHARS),
      }));
      const expiresAt = new Date(now.getTime() + CONVERSATION_MS);
      const _id = key(`chat:${operatorId}`);
      // Misma sesión y vigente: se agrega al final y se conservan los últimos.
      const kept = await conversations.updateOne(
        { _id, ...scope, grantId, expiresAt: { $gt: now } },
        {
          $push: { turns: { $each: clean, $slice: -CONVERSATION_TURNS } },
          $set: { expiresAt },
        },
        options,
      );
      if (kept.matchedCount === 1) return;
      // Sesión nueva o vencida: empieza de cero.
      await conversations.updateOne(
        { _id },
        {
          $set: {
            ...scope,
            operatorId,
            grantId,
            turns: clean.slice(-CONVERSATION_TURNS),
            expiresAt,
          },
        },
        { upsert: true, ...options },
      );
    },
  };
}
