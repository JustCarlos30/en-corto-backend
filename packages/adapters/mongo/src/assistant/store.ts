import type {
  AssistantPlan,
  AssistantStore,
  ChatTurn,
  PlanStep,
  TestMode,
} from "@encorto/application";
import {
  CONVERSATION_MS,
  CONVERSATION_TURNS,
  TURN_CHARS,
} from "@encorto/application";
import type { Db } from "mongodb";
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
};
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
    memoryIndexes(db),
  ]);
  const memory = memoryStore(db, scope, 20);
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
  };
}
