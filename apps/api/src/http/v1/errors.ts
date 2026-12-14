// Errores de la API v1: siempre `{ error: { code, message } }` (docs/api/openapi.yaml).
// `message` es para mostrar a la operadora; nunca lleva detalle interno.

export type V1ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "signup_required"
  | "not_found"
  | "method_not_allowed"
  | "conflict"
  | "payload_too_large"
  | "unsupported_media_type"
  | "unprocessable"
  | "rate_limited"
  | "not_implemented"
  | "unavailable";

const DEFAULTS: Record<V1ErrorCode, [number, string]> = {
  bad_request: [400, "Solicitud inválida."],
  unauthorized: [401, "Inicia sesión de nuevo."],
  forbidden: [403, "No tienes permiso para esto."],
  signup_required: [403, "Termina tu alta para continuar."],
  not_found: [404, "No existe."],
  method_not_allowed: [405, "Método no permitido."],
  conflict: [409, "El estado cambió; vuelve a cargar."],
  payload_too_large: [413, "El contenido es demasiado grande."],
  unsupported_media_type: [415, "Manda JSON."],
  unprocessable: [422, "Revisa los datos."],
  rate_limited: [429, "Demasiados intentos; espera un momento."],
  not_implemented: [501, "Aún no disponible."],
  unavailable: [503, "Servicio no disponible."],
};

export class V1Error extends Error {
  readonly status: number;
  constructor(
    readonly code: V1ErrorCode,
    message?: string,
    readonly headers: Record<string, string> = {},
  ) {
    const [status, fallback] = DEFAULTS[code];
    super(message ?? fallback);
    this.status = status;
  }
}

/** Traduce el status de un `HttpError` (body.ts, respond.ts) al código v1. */
export function codeForStatus(status: number): V1ErrorCode {
  const found = (Object.keys(DEFAULTS) as V1ErrorCode[]).find(
    (code) => DEFAULTS[code][0] === status,
  );
  return found ?? (status >= 500 ? "unavailable" : "bad_request");
}

export const notImplemented = (): never => {
  throw new V1Error("not_implemented");
};
