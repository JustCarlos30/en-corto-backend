import { type Env, required } from "./env.js";

/** Interpretación con Claude: opcional, se activa al definir LLM_API_KEY. El modelo se elige explícitamente. */
export function readLlmConfig(env: Env) {
  return env.LLM_API_KEY
    ? {
        apiKey: required(env, "LLM_API_KEY"),
        model: required(env, "LLM_MODEL"),
      }
    : undefined;
}
