import type {
  AssistantPlan,
  AssistantStore,
  ChatTurn,
  MemoryFact,
  PlanStep,
  TestMode,
} from "@yacayo/application";
import {
  CONVERSATION_MS,
  CONVERSATION_TURNS,
  TURN_CHARS,
} from "@yacayo/application";
import type { Db } from "mongodb";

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
};
type ConversationDoc = Scope & {
  _id: string;
  operatorId: string;
  grantId: string;
  turns: ChatTurn[];
  expiresAt: Date;
};
type MemoryDoc = Scope & {
  _id: string;
  id: string;
  subject?: string;
  subjectKey?: string;
  fact?: string;
  status: "active" | "forgotten";
  approvedBy: string;
  approvedAt: Date;
  forgottenBy?: string;
  forgottenAt?: Date;
};

/** Hechos activos por empresa y modo; evita que la memoria crezca sin control. */
export const MEMORY_LIMIT = 500;
const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };
const normalize = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();

export async function openAssistantStore(
  db: Db,
  scope: Scope,
): Promise<AssistantStore> {
  const plans = db.collection<PlanDoc>("assistant_plans");
  const memory = db.collection<MemoryDoc>("business_memory");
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
    memory.createIndex({
      businessId: 1,
      mode: 1,
      status: 1,
      subjectKey: 1,
      approvedAt: -1,
    }),
  ]);
  const publicFact = (doc: MemoryDoc): MemoryFact => ({
    id: doc.id,
    subject: doc.subject ?? "",
    fact: doc.fact ?? "",
    approvedBy: doc.approvedBy,
    approvedAt: doc.approvedAt.toISOString(),
  });
  return {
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
        },
        options,
      );
    },
    async pendingPlan(operatorId, now) {
      const latest = await plans.findOne(
        { ...scope, operatorId, expiresAt: { $gt: now } },
        { sort: { createdAt: -1 } },
      );
      return latest
        ? latest.steps.filter((s) => latest.pending.includes(s.n))
        : [];
    },
    async claimPlanSteps(operatorId, selection, now) {
      // Solo el plan más reciente de esa operadora; uno anterior no se aprueba
      // por accidente con un «Aprobar todo» posterior.
      const latest = await plans.findOne(
        { ...scope, operatorId, expiresAt: { $gt: now } },
        { sort: { createdAt: -1 }, projection: { _id: 1 } },
      );
      if (!latest) return [];
      const wanted =
        selection === "all" ? { $exists: true, $ne: [] } : { $in: selection };
      const before = await plans.findOneAndUpdate(
        { _id: latest._id, ...scope, operatorId, pending: wanted },
        selection === "all"
          ? { $set: { pending: [] } }
          : { $pull: { pending: { $in: selection } } },
        { returnDocument: "before", includeResultMetadata: false, ...options },
      );
      if (!before) return [];
      return before.steps.filter(
        (s) =>
          before.pending.includes(s.n) &&
          (selection === "all" || selection.includes(s.n)),
      );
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
    async remember(fact, approvedBy, now) {
      const active = await memory.countDocuments({
        ...scope,
        status: "active",
      });
      if (active >= MEMORY_LIMIT) return "full";
      await memory.updateOne(
        { _id: key(fact.id), ...scope },
        {
          $setOnInsert: {
            ...scope,
            id: fact.id,
            subject: fact.subject,
            subjectKey: normalize(fact.subject),
            fact: fact.fact,
            status: "active",
            approvedBy,
            approvedAt: now,
          },
        },
        { upsert: true, ...options },
      );
      return "saved";
    },
    async recall(subject) {
      const docs = await memory
        .find({
          ...scope,
          status: "active",
          ...(subject ? { subjectKey: normalize(subject) } : {}),
        })
        .sort({ approvedAt: -1 })
        .limit(20)
        .toArray();
      return docs.map(publicFact);
    },
    async forget(id, operatorId, now) {
      // Se borra el contenido; queda quién lo aprobó, quién lo olvidó y cuándo.
      const result = await memory.updateOne(
        { _id: key(id), ...scope, status: "active" },
        {
          $set: {
            status: "forgotten",
            forgottenBy: operatorId,
            forgottenAt: now,
          },
          $unset: { subject: "", subjectKey: "", fact: "" },
        },
        options,
      );
      return result.modifiedCount === 1;
    },
  };
}
