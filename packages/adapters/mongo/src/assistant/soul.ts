import {
  parseSoulInput,
  type SoulInput,
  type SoulStore,
  type TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";

type Scope = { businessId: string; mode: TestMode };
type SoulDoc = Scope &
  SoulInput & {
    _id: string;
    updatedAt: Date;
    updatedBy: string;
  };

const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };

/**
 * Alma del equipo (colección business_soul, D18): un documento por
 * consultorio y modo, con `_id` determinista. No necesita índices propios, así
 * que abrir no crea nada: el api solo lee y escribe, el worker solo lee.
 */
export async function openBusinessSoul(
  db: Db,
  scope: Scope,
): Promise<SoulStore> {
  const souls = db.collection<SoulDoc>("business_soul");
  const _id = JSON.stringify([scope.businessId, scope.mode]);
  return {
    async get() {
      const doc = await souls.findOne(
        { _id, ...scope },
        { timeoutMS: options.timeoutMS },
      );
      if (!doc) return null;
      // Lo guardado se revisa igual que lo que llega: un documento que no
      // cumple el contrato no llega ni a la API ni al asistente.
      const soul = parseSoulInput(doc);
      if (typeof soul === "string" || !(doc.updatedAt instanceof Date))
        return null;
      return {
        ...soul,
        updatedAt: doc.updatedAt.toISOString(),
        updatedBy: String(doc.updatedBy),
      };
    },
    async save(soul, operatorId, now) {
      const fields = {
        voice: soul.voice,
        treatment: soul.treatment,
        introduction: soul.introduction,
        rules: soul.rules,
      };
      await souls.updateOne(
        { _id, ...scope },
        {
          $set: { ...fields, updatedAt: now, updatedBy: operatorId },
          $setOnInsert: { ...scope },
        },
        { upsert: true, ...options },
      );
      return {
        ...fields,
        updatedAt: now.toISOString(),
        updatedBy: operatorId,
      };
    },
  };
}
