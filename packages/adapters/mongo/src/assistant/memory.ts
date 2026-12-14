import type {
  AssistantStore,
  MemoryFact,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";

type Scope = { businessId: string; mode: TestMode };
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
export type MemoryStore = Pick<
  AssistantStore,
  "remember" | "recall" | "forget"
>;

/** Hechos activos por empresa y modo; evita que la memoria crezca sin control. */
export const MEMORY_LIMIT = 500;
const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };
const normalize = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
const collection = (db: Db) => db.collection<MemoryDoc>("business_memory");

export const memoryIndexes = (db: Db) =>
  collection(db).createIndex({
    businessId: 1,
    mode: 1,
    status: 1,
    subjectKey: 1,
    approvedAt: -1,
  });

/**
 * Memoria del negocio (colección business_memory). El asistente la usa con
 * `limit` 20 (lo que cabe en el contexto); el panel ve más.
 */
export function memoryStore(db: Db, scope: Scope, limit: number): MemoryStore {
  const memory = collection(db);
  const key = (id: string) =>
    JSON.stringify([scope.businessId, scope.mode, id]);
  const publicFact = (doc: MemoryDoc): MemoryFact => ({
    id: doc.id,
    subject: doc.subject ?? "",
    fact: doc.fact ?? "",
    approvedBy: doc.approvedBy,
    approvedAt: doc.approvedAt.toISOString(),
  });
  return {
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
        .limit(limit)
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

/** Panel web: solo lee y olvida; nunca agrega hechos (eso es del worker). */
export async function openBusinessMemory(
  db: Db,
  scope: Scope,
): Promise<Pick<AssistantStore, "recall" | "forget">> {
  await memoryIndexes(db);
  const { recall, forget } = memoryStore(db, scope, 100);
  return { recall, forget };
}
