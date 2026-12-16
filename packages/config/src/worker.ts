import { readBaseConfig } from "./base.js";
import { readBusinessConfig } from "./business-access.js";
import { readConnectionsConfig } from "./connections.js";
import { readDemoBudget } from "./demo-budget.js";
import { type Env, integer, required } from "./env.js";
import { readWorkerPayments } from "./payments.js";
import { readTemplateSender, readTestChat } from "./templates.js";

// Configuración del worker (envío de plantillas, acceso de empresa y pagos).

export function readWorkerConfig(env: Env) {
  const { mode, mongoUri } = readBaseConfig(env);
  const business = readBusinessConfig(env, mode);
  const pollMs = integer(env, "TEMPLATE_POLL_MS", 1000, 50, 60000);
  const testRecipient =
    business && env.KAPSO_TEST_TO ? readTestChat(env).recipient : undefined;
  if (mode === "preview")
    return {
      mode,
      mongoUri,
      pollMs,
      business,
      testRecipient,
      payments: readWorkerPayments(env, mode),
      connections: readConnectionsConfig(env, "worker"),
      demoBudget: readDemoBudget(env),
    } as const;
  const apiKey = required(env, "KAPSO_API_KEY", /^\S+$/);
  return {
    mode,
    mongoUri,
    pollMs,
    testRecipient,
    payments: readWorkerPayments(env, mode),
    connections: readConnectionsConfig(env, "worker"),
    // D36: tope de gasto de la demo por cuenta; undefined = apagado.
    demoBudget: readDemoBudget(env),
    business: business ? { ...business, apiKey } : undefined,
    // A new business can sign in before it has a patient or approved templates.
    kapso: !env.KAPSO_TEST_TO ? undefined : readTemplateSender(env, apiKey),
  } as const;
}
