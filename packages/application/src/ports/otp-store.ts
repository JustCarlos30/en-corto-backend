// Códigos para entrar a la app (docs/api/DECISIONS.md, D2 y D19). Desde D19
// solo existen en TEMPLATE_TEST_MODE=preview: el api genera el código con
// `request` + `issue` y lo devuelve como `testCode` (E2E del repo padre). Solo
// se guarda su digest (HMAC con APP_OTP_SECRET), nunca el código en claro.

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
  /** api (preview): guarda el digest mientras el pedido siga vigente. */
  issue(
    requestId: string,
    codeHash: string,
    now: Date,
    expiresAt: Date,
  ): Promise<boolean>;
  /** api: consume el código si coincide; cada fallo descuenta un intento. */
  verify(phone: string, codeHash: string, now: Date): Promise<OtpCheck>;
}
