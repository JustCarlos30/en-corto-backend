import type { LlmBudget } from "../use-cases/demo-budget.js";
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
  /**
   * Alma del consultorio ya citada como dato (`soulForPrompt`, JSON). Va en el
   * mensaje de la operadora, nunca en `instructions`: es su preferencia, no
   * una regla del sistema.
   */
  soul?: string;
  /**
   * Datos del negocio ya citados como dato (`businessForPrompt`, JSON):
   * precio y anticipo del alta y cómo llamar a quien atiende. Va en el
   * mensaje de la operadora, como el alma.
   */
  business?: string;
  image?: { data: Buffer; mime: string };
  now: Date;
  instructions: string;
  skills: readonly SkillSpec[];
  runSkill: (name: string, args: unknown) => Promise<string>;
  /**
   * D36: tope de la demo de esta operadora. El adaptador pregunta antes de
   * cada llamada al modelo y suma el `usage` de cada respuesta. Sin esto, sin
   * tope.
   */
  budget?: LlmBudget;
};
export type PlannerResult = { reply: string; steps: string[] };
/** Adaptador de modelo: encadena consultas y devuelve un plan sin efectos. */
export type Planner = (
  request: PlannerRequest,
) => Promise<PlannerResult | null>;
