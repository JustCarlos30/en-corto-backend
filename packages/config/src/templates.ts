import { type Env, required } from "./env.js";

// Chat de prueba de Kapso y plantillas aprobadas de WhatsApp.

export function readTestChat(env: Env) {
  return {
    phoneNumberId: required(env, "KAPSO_PHONE_NUMBER_ID", /^\d+$/),
    recipient: required(env, "KAPSO_TEST_TO", /^\+?[1-9]\d{6,14}$/).replace(
      /^\+/,
      "",
    ),
  };
}

/** Envío de plantillas del worker; requiere la llave de Kapso ya validada. */
export function readTemplateSender(env: Env, apiKey: string) {
  return {
    apiKey,
    ...readTestChat(env),
    language: required(
      env,
      "KAPSO_TEMPLATE_LANGUAGE",
      /^[a-z]{2,3}(?:_[A-Z]{2})?$/,
    ),
    names: {
      recordatorio: required(
        env,
        "KAPSO_TEMPLATE_RECORDATORIO",
        /^[a-z0-9_]+$/,
      ),
      confirmacion: required(
        env,
        "KAPSO_TEMPLATE_CONFIRMACION",
        /^[a-z0-9_]+$/,
      ),
    },
  };
}
