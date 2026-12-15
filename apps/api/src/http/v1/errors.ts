// Errores de la API v1: siempre `{ error: { code, message } }` (docs/api/openapi.yaml).
// `message` es para mostrar a la operadora; nunca lleva detalle interno.

type V1ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "signup_required"
  | "not_found"
  | "method_not_allowed"
  | "conflict"
  | "clabe_taken"
  | "otp_disabled"
  | "payload_too_large"
  | "unsupported_media_type"
  | "unprocessable"
  | "rate_limited"
  | "not_implemented"
  | "unavailable"
  | "invalid_credentials"
  | "password_login_disabled"
  | "linked_account_not_ready";

const DEFAULTS: Record<V1ErrorCode, [number, string]> = {
  bad_request: [400, "Solicitud inválida."],
  unauthorized: [401, "Inicia sesión de nuevo."],
  forbidden: [403, "No tienes permiso para esto."],
  signup_required: [403, "Termina tu alta para continuar."],
  not_found: [404, "No existe."],
  method_not_allowed: [405, "Método no permitido."],
  conflict: [409, "El estado cambió; vuelve a cargar."],
  // D22: misma respuesta para una CLABE de otra cuenta y para la reservada.
  clabe_taken: [
    409,
    "Esa CLABE ya está registrada en otra cuenta. Si es tuya, escríbenos.",
  ],
  otp_disabled: [410, "Entra con Google."],
  payload_too_large: [413, "El contenido es demasiado grande."],
  unsupported_media_type: [415, "Manda JSON."],
  unprocessable: [422, "Revisa los datos."],
  rate_limited: [429, "Demasiados intentos; espera un momento."],
  not_implemented: [501, "Aún no disponible."],
  unavailable: [503, "Servicio no disponible."],
  // Entrar con correo (D23). Van al final: `codeForStatus` toma el primero
  // de cada status, así que 401 y 404 siguen siendo `unauthorized` y `not_found`.
  invalid_credentials: [401, "Correo o contraseña incorrectos."],
  password_login_disabled: [404, "Entra con Google."],
  linked_account_not_ready: [
    409,
    "La cuenta de demostración aún no está lista.",
  ],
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
