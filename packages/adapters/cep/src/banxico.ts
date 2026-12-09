import { type DefaultTreeAdapterMap, parse } from "parse5";

type Node = DefaultTreeAdapterMap["node"];
function elements(node: Node, tag: string): DefaultTreeAdapterMap["element"][] {
  const found = "tagName" in node && node.tagName === tag ? [node] : [];
  return [
    ...found,
    ...("childNodes" in node
      ? node.childNodes.flatMap((child) => elements(child, tag))
      : []),
  ];
}
function text(node: Node): string {
  if (node.nodeName === "#text" && "value" in node) return node.value;
  return "childNodes" in node ? node.childNodes.map(text).join("") : "";
}
function normalized(node: Node): string {
  return text(node).trim().replace(/\s+/g, " ");
}

/** El POST oficial devuelve HTML, no una API JSON estable. Cambios = unknown. */
export function verdict(
  html: string,
  filename: string,
): "valid" | "invalid" | "unknown" {
  const doc = parse(html);
  const tables = elements(doc, "table");
  const details = tables.filter((t) =>
    t.attrs.some((a) => a.name === "id" && a.value === "comprobantesCEP"),
  );
  const summaries = tables.filter(
    (t) =>
      elements(t, "th").map(normalized).join("|") === "Total|Válidos|Inválidos",
  );
  const detail = details[0];
  const summary = summaries[0];
  if (
    details.length !== 1 ||
    summaries.length !== 1 ||
    !detail ||
    !summary ||
    elements(detail, "th").map(normalized).join("|") !==
      "Archivo|Validez Sello Digital|Ver detalle"
  )
    return "unknown";
  const rows = elements(detail, "tr").filter(
    (row) => elements(row, "td").length > 0,
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) return "unknown";
  const cells = elements(row, "td");
  if (cells.length !== 3 || !cells[0] || normalized(cells[0]) !== filename)
    return "unknown";
  const counts = elements(summary, "td").map(normalized).join("|");
  if (counts === "1|1|0" && cells[1] && normalized(cells[1]) !== "X")
    return "valid";
  if (counts === "1|0|1") return "invalid";
  return "unknown";
}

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
