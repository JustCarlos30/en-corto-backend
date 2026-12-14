import {
  type TemplateSender,
  type TemplateStore,
  type TestMode,
  processNextTemplate,
} from "@encorto/application";

// Las pruebas de plantillas solo corren sin empresa y con envío posible (o en preview).
export function templatesEnabled(
  hasBusiness: boolean,
  mode: TestMode,
  sender: TemplateSender | null,
) {
  return !hasBusiness && (mode === "preview" || Boolean(sender));
}

// Procesa la siguiente prueba de plantilla pendiente.
export function processTemplates(deps: {
  store: TemplateStore;
  mode: TestMode;
  sender: TemplateSender | null;
  now?: () => string;
}) {
  return processNextTemplate(
    deps.store,
    deps.mode,
    deps.sender,
    deps.now ?? (() => new Date().toISOString()),
  );
}
