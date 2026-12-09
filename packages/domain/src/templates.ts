// Plantillas de prueba y el ciclo de vida de sus trabajos.
export type TemplateName = "recordatorio" | "confirmacion";
export type TestMode = "preview" | "live";

export const templates: Record<TemplateName, string> = {
  recordatorio:
    "PRUEBA: Te recordamos tu cita. Este mensaje es solo de prueba.",
  confirmacion:
    "PRUEBA: Tu cita está confirmada. Este mensaje es solo de prueba.",
};

export function isTemplateName(value: unknown): value is TemplateName {
  return value === "recordatorio" || value === "confirmacion";
}

export interface TemplateJob {
  id: string;
  template: TemplateName;
  mode: TestMode;
  status:
    | "queued"
    | "processing"
    | "previewed"
    | "accepted"
    | "failed"
    | "unknown";
  createdAt: string;
  updatedAt: string;
  preview?: string;
  providerMessageId?: string;
  operatorId?: string;
}

export type JobOutcome =
  | { status: "previewed"; preview: string }
  | { status: "accepted"; providerMessageId: string }
  | { status: "failed" | "unknown" };
