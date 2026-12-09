// Cliente HTTP de OpenAI con tiempo límite y respuesta acotada.

const MAX_RESPONSE_BYTES = 65536;

export type OpenAiRequest = (
  path: string,
  body: FormData | string,
) => Promise<unknown>;

export function createOpenAiRequest(
  apiKey: string,
  transport: typeof fetch,
): OpenAiRequest {
  return async (path, body) => {
    const response = await transport(`https://api.openai.com/v1/${path}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(typeof body === "string"
          ? { "content-type": "application/json" }
          : {}),
      },
      body,
    });
    if (!response.ok || !response.body)
      throw new Error("Interpretation unavailable");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > MAX_RESPONSE_BYTES)
          throw new Error("Interpretation too large");
        chunks.push(part.value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally {
      await reader.cancel().catch(() => {});
    }
  };
}
