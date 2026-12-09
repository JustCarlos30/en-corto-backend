import type { Env } from "./env.js";

/** Modo de plantillas y conexión a Mongo, comunes a API y worker. */
export function readBaseConfig(env: Env) {
  const mode = env.TEMPLATE_TEST_MODE ?? "preview";
  if (mode !== "preview" && mode !== "live")
    throw new Error("Revisa TEMPLATE_TEST_MODE");
  const mongoUri =
    env.MONGO_URI ?? "mongodb://mongo:27017/yacayo?replicaSet=rs0";
  if (!/^mongodb(?:\+srv)?:\/\/.+/.test(mongoUri))
    throw new Error("Revisa MONGO_URI");
  return { mongoUri, mode } as const;
}
