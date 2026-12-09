import { type DefaultTreeAdapterMap, parse } from "parse5";

// Interpreta el HTML de resultados del validador CEP de Banxico.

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
