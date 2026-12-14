// Códigos de WhatsApp para entrar a la app (docs/api/DECISIONS.md, D2).
// Mismo patrón que el enlace de «Entrar»: el api encola, el worker genera el
// código, lo manda y guarda solo su digest (HMAC con APP_OTP_SECRET). Nunca
// se guarda el código en claro. En TEMPLATE_TEST_MODE=preview el api genera
// el código él mismo con `request` + `issue` y lo devuelve como `testCode`.

export type OtpRequest =
  | { status: "queued"; requestId: string }
  /** Ya hay un código reciente para ese teléfono (OTP_RESEND_MS) o pasó el tope. */
  | { status: "throttled"; retryAfterSeconds: number };

export type OtpCheck =
  | { status: "ok" }
  | { status: "invalid"; attemptsLeft: number }
  | { status: "expired" }
  /** Agotó OTP_MAX_ATTEMPTS: hay que pedir otro código. */
  | { status: "locked" };

export interface OtpStore {
  /** api: pide un código; invalida cualquier código anterior del teléfono. */
  request(phone: string, now: Date): Promise<OtpRequest>;
  /** worker: reclama un pedido de hace menos de un minuto, una sola vez. */
  claim(now: Date): Promise<{ requestId: string; phone: string } | null>;
  /** worker (o api en preview): guarda el digest mientras el pedido siga vigente. */
  issue(
    requestId: string,
    codeHash: string,
    now: Date,
    expiresAt: Date,
  ): Promise<boolean>;
  /** api: consume el código si coincide; cada fallo descuenta un intento. */
  verify(phone: string, codeHash: string, now: Date): Promise<OtpCheck>;
}

/** worker: manda el código con la plantilla de autenticación de WhatsApp. */
export interface OtpSender {
  send(phone: string, code: string): Promise<"accepted" | "failed" | "unknown">;
}
