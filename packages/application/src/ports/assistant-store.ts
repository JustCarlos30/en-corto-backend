import type { Attendance } from "@yacayo/domain";

export type MemoryFact = {
  id: string;
  subject: string;
  fact: string;
  approvedBy: string;
  approvedAt: string;
};

export type PlanStep =
  | { n: number; kind: "charge"; chargeId: string; summary: string }
  | { n: number; kind: "remind"; id: string; at: string; summary: string }
  | {
      n: number;
      kind: "attendance";
      id: string;
      value: Attendance;
      summary: string;
    }
  | {
      n: number;
      kind: "patient";
      alias: string;
      phone: string;
      consent: boolean;
      summary: string;
    }
  | {
      n: number;
      kind: "remember";
      subject: string;
      fact: string;
      summary: string;
    };

export type AssistantPlan = {
  id: string;
  operatorId: string;
  createdAt: string;
  expiresAt: string;
  steps: PlanStep[];
};

/** Puerto de persistencia de planes y memoria, con ámbito empresa + modo. */
export interface AssistantStore {
  savePlan(plan: AssistantPlan): Promise<void>;
  /** Pasos aún pendientes del plan vigente más reciente; solo lectura. */
  /**
   * Reclama atómicamente pasos pendientes del plan vigente más reciente de la
   * operadora. Un paso reclamado no vuelve a devolverse.
   */
  pendingPlan(operatorId: string, now: Date): Promise<PlanStep[]>;
  claimPlanSteps(
    operatorId: string,
    selection: number[] | "all",
    now: Date,
  ): Promise<PlanStep[]>;
  remember(
    fact: Omit<MemoryFact, "approvedAt" | "approvedBy">,
    approvedBy: string,
    now: Date,
  ): Promise<"saved" | "full">;
  recall(subject?: string): Promise<MemoryFact[]>;
  forget(id: string, operatorId: string, now: Date): Promise<boolean>;
}
