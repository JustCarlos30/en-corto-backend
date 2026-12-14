import type { ChatPlanInfo, TestMode } from "@encorto/application";
import type { Db } from "mongodb";

// Lectura mínima de un plan recién guardado por el asistente, para publicar
// `plan.created`. Solo lee `assistant_plans` (mismo _id que savePlan); el
// contrato del plan store no cambia.
type PlanDoc = {
  _id: string;
  businessId: string;
  mode: TestMode;
  operatorId: string;
  steps: unknown[];
  expiresAt: Date;
};

export function chatPlanInfo(db: Db, mode: TestMode): ChatPlanInfo {
  const plans = db.collection<PlanDoc>("assistant_plans");
  return async (businessId, operatorId, planId) => {
    const doc = await plans.findOne(
      {
        _id: JSON.stringify([businessId, mode, planId]),
        businessId,
        mode,
        operatorId,
      },
      { projection: { steps: 1, expiresAt: 1 }, timeoutMS: 2_000 },
    );
    return doc
      ? { steps: doc.steps.length, expiresAt: doc.expiresAt.toISOString() }
      : null;
  };
}
