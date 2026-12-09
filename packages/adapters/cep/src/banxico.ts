import { verdict } from "./banxico-html.js";

// Cliente HTTP del validador oficial de CEP de Banxico.

export const BANXICO = "https://www.banxico.org.mx/validador-cep-spei/";
const MAX_HTML_BYTES = 2 * 1024 * 1024;
async function boundedBody(response: Response): Promise<string> {
  if (!response.body) throw new Error("response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_HTML_BYTES) throw new Error("response");
      chunks.push(next.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function officialVerdict(
  xml: string,
  filename: string,
  transport: typeof fetch,
  timeoutMs: number,
): Promise<"valid" | "invalid" | "unknown"> {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await transport(BANXICO, { redirect: "error", signal });
  if (!response.ok) return "unknown";
  // Sesión exclusivamente por validación, sin cookies compartidas entre clientes.
  const cookie = response.headers
    .getSetCookie()
    .map((entry) => entry.split(";")[0])
    .filter(Boolean)
    .join("; ");
  await boundedBody(response);
  const body = new FormData();
  body.append("file[0]", new Blob([xml], { type: "text/xml" }), filename);
  const result = await transport(`${BANXICO}Validador`, {
    method: "POST",
    body,
    redirect: "error",
    signal,
    headers: cookie ? { cookie } : {},
  });
  if (
    !result.ok ||
    !(result.headers.get("content-type") ?? "")
      .toLowerCase()
      .includes("text/html")
  )
    return "unknown";
  return verdict(await boundedBody(result), filename);
}
