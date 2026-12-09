import { type Env, required } from "./env.js";

/** Interpretación con LLM: opcional, se activa al definir LLM_API_KEY. */
export function readLlmConfig(env: Env) {
  return env.LLM_API_KEY
    ? {
        apiKey: required(env, "LLM_API_KEY"),
        model: required(env, "LLM_MODEL"),
        audioModel: required(env, "LLM_AUDIO_MODEL"),
      }
    : undefined;
}
