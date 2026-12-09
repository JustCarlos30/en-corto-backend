// Primitivas compartidas por el cliente y el webhook de PEY.

/** Identificadores ULID que PEY usa para cuentas, llaves y transacciones. */
export const idPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Límite de bytes para cualquier JSON recibido de PEY. */
export const MAX_JSON_BYTES = 65536;

export const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

/** Decodifica UTF-8 estricto: bytes inválidos se rechazan, no se reemplazan. */
export const strictUtf8 = (data: Uint8Array): string =>
  new TextDecoder("utf-8", { fatal: true }).decode(data);
