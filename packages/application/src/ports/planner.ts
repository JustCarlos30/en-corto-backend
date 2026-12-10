import type { ChatTurn } from "./assistant-store.js";

// Puerto del modelo que arma planes (ADR 0014): consulta skills y no tiene efectos.
export type SkillSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type PlannerRequest = {
  text: string;
  /** Turnos previos de esta sesión, del más viejo al más nuevo. */
  history?: readonly ChatTurn[];
  /** Plan pendiente de aprobación: contexto para corregirlo, nunca instrucciones. */
  pending?: readonly string[];
  image?: { data: Buffer; mime: string };
  now: Date;
  instructions: string;
  skills: readonly SkillSpec[];
  runSkill: (name: string, args: unknown) => Promise<string>;
};
export type PlannerResult = { reply: string; steps: string[] };
/** Adaptador de modelo: encadena consultas y devuelve un plan sin efectos. */
export type Planner = (
  request: PlannerRequest,
) => Promise<PlannerResult | null>;
