import { MAX_JSON_BYTES, obj, strictUtf8 } from "./shared.js";

/** Lee la respuesta con tope de tamaño y siempre libera el stream. */
export async function readJson(
  response: Response,
  maxBytes = MAX_JSON_BYTES,
): Promise<Record<string, unknown>> {
  if (!response.body) throw new Error("Invalid provider response");
  let length = 0;
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > maxBytes) throw new Error("Invalid provider response");
      chunks.push(chunk.value);
    }
    return obj(JSON.parse(strictUtf8(Buffer.concat(chunks))));
  } finally {
    await reader.cancel().catch(() => {});
  }
}
