// Motivo corto y seguro de por qué no abrió un store: código de Mongo y la
// colección que nombra el error. Nunca el mensaje completo (puede traer datos
// de la consulta) ni nada del URI.

/** «Unauthorized (13), colección app_events» o «Error» si no hay más. */
export function storeFailure(error: unknown): string {
  const e = (error ?? {}) as {
    name?: unknown;
    code?: unknown;
    codeName?: unknown;
    message?: unknown;
  };
  const codeName =
    typeof e.codeName === "string" && /^[A-Za-z]{1,60}$/.test(e.codeName)
      ? e.codeName
      : undefined;
  const code = typeof e.code === "number" ? e.code : undefined;
  const name =
    typeof e.name === "string" && /^[A-Za-z]{1,60}$/.test(e.name)
      ? e.name
      : "Error";
  // Mongo: «not authorized on db to execute command { createIndexes: "x", … }».
  const collection =
    typeof e.message === "string"
      ? /\b(?:createIndexes|insert|update|delete|find|findAndModify|aggregate|listIndexes|create)\s*:\s*"([A-Za-z0-9_.-]{1,120})"/.exec(
          e.message,
        )?.[1]
      : undefined;
  const head =
    codeName || code !== undefined
      ? `${codeName ?? name}${code !== undefined ? ` (${code})` : ""}`
      : name;
  return collection ? `${head}, colección ${collection}` : head;
}
