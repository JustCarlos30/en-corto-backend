// Líneas de log para diagnosticar sin datos personales: códigos estables y la
// clase del error; nunca el texto de un mensaje, teléfonos, correos, tokens,
// nombres ni el `message` crudo del error (el de Mongo puede traer el filtro
// de la consulta). De un error de permisos de Mongo sí se dice qué acción y
// qué colección faltan, que es lo que hay que dar de alta en Atlas.

const WORD = /^[\w.-]{1,60}$/;

/** `error=MongoServerError code=13 codeName=Unauthorized action=find collection=business_soul`. */
export function errorTag(error: unknown): string {
  if (!(error instanceof Error)) return `error=${typeof error}`;
  const e = error as Error & { code?: unknown; codeName?: unknown };
  const name = WORD.test(e.name) ? e.name : "Error";
  const parts = [`error=${name}`];
  if (
    typeof e.code === "number" ||
    (typeof e.code === "string" && /^[A-Z0-9_]{1,40}$/.test(e.code))
  )
    parts.push(`code=${e.code}`);
  if (typeof e.codeName === "string" && WORD.test(e.codeName))
    parts.push(`codeName=${e.codeName}`);
  // «not authorized on yacayo to execute command { find: "business_soul", … }»
  const denied =
    /not authorized on [\w-]+ to execute command \{ (\w+): "([\w.-]+)"/.exec(
      e.message,
    );
  if (denied) parts.push(`action=${denied[1]}`, `collection=${denied[2]}`);
  return parts.join(" ");
}

/**
 * Una línea por `key` cada `windowMs` (por omisión un minuto): una falla que
 * se repite en cada ciclo del sondeo no inunda el log. La siguiente línea
 * dice cuántas se omitieron.
 */
export function rateLimitedLog(
  log: (line: string) => void,
  windowMs = 60_000,
  now: () => number = Date.now,
) {
  const seen = new Map<string, { at: number; skipped: number }>();
  return (key: string, line: string) => {
    const t = now();
    const last = seen.get(key);
    if (last && t - last.at < windowMs) {
      last.skipped++;
      return;
    }
    if (seen.size >= 200) seen.clear();
    seen.set(key, { at: t, skipped: 0 });
    log(last?.skipped ? `${line} (+${last.skipped} omitidas)` : line);
  };
}
