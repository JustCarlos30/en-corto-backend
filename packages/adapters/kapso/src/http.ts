// Primitivas compartidas para hablar con Kapso y leer sus webhooks.

/** API pública fija de Kapso (proxy de WhatsApp Cloud API). */
export const KAPSO_API = "https://api.kapso.ai/meta/whatsapp/v24.0";

export type Headers = Record<string, string | string[] | undefined>;
type ObjectValue = Record<string, unknown>;

export function object(value: unknown): ObjectValue {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as ObjectValue)
    : {};
}

// Ambiguous/duplicated headers are never combined, including case variants.
export function header(headers: Headers, name: string): string | undefined {
  const matches = Object.entries(headers).filter(
    ([key]) => key.toLowerCase() === name,
  );
  const value = matches.length === 1 ? matches[0]?.[1] : undefined;
  return typeof value === "string" ? value : undefined;
}

/** Teléfono E.164 sin "+"; undefined si no tiene formato válido. */
export function phone(value: unknown): string | undefined {
  return typeof value === "string" && /^\+?\d{7,15}$/.test(value)
    ? value.replace(/^\+/, "")
    : undefined;
}

/**
 * Un celular de México llega de WhatsApp como `52…` o como `521…` (forma
 * vieja, aún presente en cuentas y en algunos envíos de Kapso). Para comparar
 * remitentes, ambas son el mismo número: `52` + los 10 dígitos. Otros países
 * quedan tal cual.
 */
export function mexicanKey(value: string): string {
  const match = /^521?(\d{10})$/.exec(value);
  return match ? `52${match[1]}` : value;
}

/** ¿Es el mismo remitente? (`52…` y `521…` del mismo celular lo son). */
export const sameSender = (a: string, b: string) =>
  mexicanKey(a) === mexicanKey(b);

/** Las dos formas (`52…` y `521…`) de un celular de México; si no, solo él. */
export function mexicanForms(value: string): string[] {
  const match = /^521?(\d{10})$/.exec(value);
  if (!match) return [value];
  const forms = [`52${match[1]}`, `521${match[1]}`];
  return [value, ...forms.filter((f) => f !== value)];
}

/** Decodifica UTF-8 estricto y parsea JSON; lanza si hay bytes inválidos. */
export function strictJson(raw: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
}

/** Forma mínima del payload entrante; solo se asume tras validar la firma. */
export type InboundPayload = {
  message: { type: string; from?: unknown; [kind: string]: unknown };
};
