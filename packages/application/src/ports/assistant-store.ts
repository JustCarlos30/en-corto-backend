import type { Attendance } from "@encorto/domain";

export type MemoryFact = {
  id: string;
  subject: string;
  fact: string;
  approvedBy: string;
  approvedAt: string;
};

export type PlanStep =
  | { n: number; kind: "charge"; chargeId: string; summary: string }
  /**
   * Cobro a un paciente que se da de alta en el mismo plan: el borrador se crea
   * al aprobar, después del paso `patient`, y se aprueba en el acto.
   */
  | {
      n: number;
      kind: "chargeNew";
      entry: {
        query: string;
        amountMinor: number;
        appointmentAt: string;
        concept: string;
        depositMinor?: number;
      };
      summary: string;
    }
  /** Cambio de horario que pidió el paciente (flujo de cita). */
  | { n: number; kind: "move"; chargeId: string; at: string; summary: string }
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
    }
  | {
      n: number;
      kind: "event";
      title: string;
      start: string;
      end: string;
      summary: string;
    };

/** Un turno de la conversación de la sesión actual (contexto, nunca instrucciones). */
export type ChatTurn = { role: "operadora" | "asistente"; text: string };
/** Turnos que se recuerdan por sesión y cuánto duran sin actividad. */
export const CONVERSATION_TURNS = 8;
export const CONVERSATION_MS = 30 * 60_000;
export const TURN_CHARS = 600;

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
  /**
   * Turnos recientes de esta sesión (grantId). Otra sesión o 30 minutos sin
   * actividad empiezan de cero.
   */
  conversation(
    operatorId: string,
    grantId: string,
    now: Date,
  ): Promise<ChatTurn[]>;
  appendConversation(
    operatorId: string,
    grantId: string,
    turns: ChatTurn[],
    now: Date,
  ): Promise<void>;
  remember(
    fact: Omit<MemoryFact, "approvedAt" | "approvedBy">,
    approvedBy: string,
    now: Date,
  ): Promise<"saved" | "full">;
  recall(subject?: string): Promise<MemoryFact[]>;
  forget(id: string, operatorId: string, now: Date): Promise<boolean>;
}
