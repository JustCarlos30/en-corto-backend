import type { Attendance } from "@encorto/domain";

export type MemoryFact = {
  id: string;
  subject: string;
  fact: string;
  approvedBy: string;
  approvedAt: string;
};

export type PlanStep =
  | {
      n: number;
      kind: "charge";
      chargeId: string;
      summary: string;
      /** Ella confirmó cobrar aunque la cita ya pasó (D27). */
      pastOk?: true;
    }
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
        /** Ella confirmó cobrar aunque la cita ya pasó (D27). */
        pastOk?: true;
      };
      summary: string;
    }
  /**
   * Cambio de horario: lo pide el paciente (flujo de cita, sin `by`) o la
   * operadora por su cuenta con `Mover <id> | <fecha>` (`by: "operator"`,
   * DECISIONS.md D17). No se expone en el contrato.
   */
  | {
      n: number;
      kind: "move";
      chargeId: string;
      at: string;
      summary: string;
      by?: "operator";
    }
  /**
   * Texto libre de la operadora a un paciente con consentimiento, solo con la
   * ventana de 24 h de WhatsApp abierta (`Mensaje <teléfono> | <texto>`).
   */
  | {
      n: number;
      kind: "message";
      phone: string;
      alias: string;
      text: string;
      summary: string;
    }
  | { n: number; kind: "remind"; id: string; at: string; summary: string }
  /** Cancelar un cobro sin pagar (D24); nunca uno pagado. */
  | { n: number; kind: "cancel"; chargeId: string; summary: string }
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

/** Quién propuso el plan: el asistente, la app (formulario) o un paciente («Mover la cita»). */
export type PlanSource = "assistant" | "app" | "patient";
/** Persona que no se pudo cobrar y por qué («Me falta para cobrar»). */
export type PlanMissing = { query: string; reason: string };

export type AssistantPlan = {
  id: string;
  operatorId: string;
  createdAt: string;
  expiresAt: string;
  steps: PlanStep[];
  /** Sin esto, `assistant`. */
  source?: PlanSource;
  missing?: PlanMissing[];
};

/**
 * Estado del plan:
 * - `pending`: vigente y sin reemplazar, con pasos por aprobar;
 * - `approved` / `partially_approved`: se aprobaron todos o algunos pasos;
 * - `rejected`: la operadora dijo «No» sin aprobar nada;
 * - `expired`: venció o lo reemplazó un plan más nuevo de su carril sin
 *   aprobar nada.
 */
export type PlanStatus =
  | "pending"
  | "approved"
  | "partially_approved"
  | "rejected"
  | "expired";

/** Resultado de ejecutar un paso aprobado (texto igual al de WhatsApp). */
export type PlanStepResult = {
  n: number;
  state: "done" | "failed";
  result: string;
  /**
   * Cobro que creó o aprobó un paso `charge`/`chargeNew` (D31). Sirve para
   * cancelar lo que dejó vivo un plan que luego se corrigió.
   */
  chargeId?: string;
};

/** Plan guardado con su historia: qué se aprobó, qué se ejecutó y cómo. */
export type PlanRecord = AssistantPlan & {
  source: PlanSource;
  /** Pasos aún sin reclamar. */
  pending: number[];
  /** Pasos reclamados al aprobar (WhatsApp o app). */
  approved: number[];
  results: PlanStepResult[];
  /** Pasos aprobados desde la app que esperan al worker para ejecutarse. */
  queued: number[];
  rejectedAt?: string;
  /** Un plan más nuevo de la misma operadora lo reemplazó. */
  supersededAt?: string;
};

/** Pasos aprobados desde la app, reclamados por el worker para ejecutarse. */
export type PlanExecution = {
  planId: string;
  operatorId: string;
  steps: PlanStep[];
};

export type PlanListFilter = {
  /** Estado como lo ve la app: `done` = aprobado completo o en parte. */
  status?: "pending" | "done" | "rejected" | "expired";
  /** `createdAt|id` del último plan de la página anterior. */
  before?: { createdAt: string; id: string };
  limit: number;
};

/** Puerto de persistencia de planes y memoria, con ámbito empresa + modo. */
export interface AssistantStore {
  /**
   * Guarda el plan y marca como reemplazados los anteriores de su carril: los
   * de la operadora (asistente o app) entre sí; el «Mover cita» de un paciente
   * solo al anterior del mismo cobro.
   */
  savePlan(plan: AssistantPlan): Promise<void>;
  /** Pasos aún pendientes del plan vigente más reciente; solo lectura. */
  pendingPlan(operatorId: string, now: Date): Promise<PlanStep[]>;
  /**
   * Reclama atómicamente pasos pendientes del plan vigente más reciente de la
   * operadora. Un paso reclamado no vuelve a devolverse. Con `planId`, ese
   * plan si sigue vigente y sin reemplazar; con `queue`, los pasos quedan en cola
   * para que el worker los ejecute (aprobación desde la app).
   */
  claimPlanSteps(
    operatorId: string,
    selection: number[] | "all",
    now: Date,
    options?: { planId?: string; queue?: boolean },
  ): Promise<PlanStep[]>;
  /**
   * Descarta sin ejecutar los pasos pendientes del plan vigente más reciente
   * (el «No»). Con `planId`, ese plan si sigue vigente. Devuelve cuántos descartó.
   */
  rejectPlan(
    operatorId: string,
    now: Date,
    options?: { planId?: string },
  ): Promise<number>;
  /** Un plan con su historia; null si no existe (o ya se purgó). */
  getPlan(id: string): Promise<PlanRecord | null>;
  /** Planes de la operadora, más reciente primero. */
  listPlans(
    operatorId: string,
    filter: PlanListFilter,
    now: Date,
  ): Promise<PlanRecord[]>;
  /**
   * Guarda el resultado de pasos ya ejecutados. Sin `planId`, en el plan más
   * reciente de la operadora que aprobó esos pasos (el «Sí» de WhatsApp).
   */
  recordPlanResults(
    operatorId: string,
    results: PlanStepResult[],
    planId?: string,
  ): Promise<void>;
  /** Para el worker: reclama una vez los pasos en cola de un plan. */
  claimPlanExecution(now: Date): Promise<PlanExecution | null>;
  /**
   * Para el worker: planes que ya vencieron y aún no se avisaron, una vez cada
   * uno (aviso `plan.updated`). Solo devuelve los que vencieron sin aprobar
   * ni rechazar nada; los demás se marcan avisados sin devolverse.
   */
  claimExpiredPlans(now: Date, limit: number): Promise<PlanRecord[]>;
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
