// REST directo a Google, como Kapso y pey: sin SDK, con timeout, sin
// redirecciones y con tope de tamaño de respuesta.

export type Transport = typeof fetch;

export async function call(
  transport: Transport,
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: unknown }> {
  const response = await transport(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.body) return { status: response.status, body: null };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 262_144) throw new Error("Google response too large");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

export const field = (body: unknown, key: string) =>
  body && typeof body === "object"
    ? (body as Record<string, unknown>)[key]
    : undefined;
export const text = (body: unknown, key: string) => {
  const value = field(body, key);
  return typeof value === "string" ? value : "";
};
