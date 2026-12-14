import { type Env, integer } from "./env.js";

// Eventos y push de la app (docs/api/DECISIONS.md, D4, D5 y D7). Todo es
// opcional: sin estas variables se usan los valores por omisión.

/** Api: sondeo del outbox para /v1/events. */
export function readAppEventsConfig(env: Env) {
  return { pollMs: integer(env, "APP_EVENTS_POLL_MS", 1000, 200, 60000) };
}

/** Worker: push con Expo y «¡Ya cayó!» por plantilla fuera de la sesión. */
export function readAppPushConfig(env: Env) {
  const accessToken = env.EXPO_ACCESS_TOKEN?.trim();
  if (
    accessToken !== undefined &&
    accessToken !== "" &&
    !/^\S{10,512}$/.test(accessToken)
  )
    throw new Error("Revisa EXPO_ACCESS_TOKEN");
  const template = env.KAPSO_TEMPLATE_YA_CAYO?.trim();
  if (template && !/^[a-z0-9_]{1,512}$/.test(template))
    throw new Error("Revisa KAPSO_TEMPLATE_YA_CAYO");
  return {
    pollMs: integer(env, "APP_PUSH_POLL_MS", 2000, 200, 60000),
    ...(accessToken ? { accessToken } : {}),
    ...(template
      ? {
          yaCayoTemplate: {
            name: template,
            language: env.KAPSO_TEMPLATE_LANGUAGE ?? "es_MX",
          },
        }
      : {}),
  } as const;
}
