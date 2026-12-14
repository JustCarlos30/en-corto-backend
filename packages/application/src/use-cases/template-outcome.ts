import {
  type JobOutcome,
  type TemplateName,
  type TestMode,
  templates,
} from "@encorto/domain";
import type { TemplateSender } from "../ports/template-sender.js";

/** Vista previa local o envío real; un error del proveedor queda incierto. */
export async function templateOutcome(
  template: TemplateName,
  mode: TestMode,
  sender: TemplateSender | null,
): Promise<JobOutcome> {
  if (mode === "preview")
    return { status: "previewed", preview: templates[template] };
  if (!sender) throw new Error("El modo live requiere un sender configurado.");
  try {
    return await sender.send(template);
  } catch {
    return { status: "unknown" };
  }
}
