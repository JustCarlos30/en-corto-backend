// Alma del equipo (DECISIONS.md, D18): cómo trabaja y habla el consultorio.
// Una por consultorio y modo. La guarda la operadora desde la app o el
// dashboard (api); el worker solo la lee para dársela al asistente.

export type SoulVoice = "cercana" | "formal" | "directa";
/** Cómo se le habla al paciente. */
export type SoulTreatment = "tu" | "usted";

/** Lo que manda la operadora (`PUT /v1/soul`, reemplazo completo). */
export type SoulInput = {
  voice: SoulVoice;
  treatment: SoulTreatment;
  /** Cómo se presenta el consultorio ante el paciente (0 a 160). */
  introduction: string;
  /** Reglas de trabajo en texto libre, una por línea (0 a 600). */
  rules: string;
};

/** Forma pública: `updatedAt` null = nunca se guardó (valores por omisión). */
export type Soul = SoulInput & { updatedAt: string | null };

/** Lo guardado, con quién y cuándo (auditoría; `updatedBy` no sale en la API). */
export type StoredSoul = SoulInput & { updatedAt: string; updatedBy: string };

export interface SoulStore {
  get(): Promise<StoredSoul | null>;
  save(soul: SoulInput, operatorId: string, now: Date): Promise<StoredSoul>;
}

/** El worker solo lee. */
export type SoulReader = Pick<SoulStore, "get">;
