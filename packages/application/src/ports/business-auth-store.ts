export type BusinessUsage = {
  templateRequests: number;
  acceptedTemplates: number;
  replies: number;
};

/** Bound to one business and mode. operatorId is an opaque internal ID, not a phone number. */
export interface BusinessAuthStore {
  /** Reserve one exchange in this UTC minute; peerKey is a 64-character hex digest.
   * Returns 0 when allowed, otherwise whole seconds until the next minute.
   * A denied reservation consumes neither the business nor the peer quota.
   */
  reserveExchange(
    peerKey: string,
    now: Date,
    limits: { perPeer: number; perBusiness: number },
  ): Promise<number>;
  /** Deduplicated by message; at most one request per operator per UTC minute. */
  queueLogin(
    operatorId: string,
    messageKey: string,
    now: Date,
  ): Promise<"queued" | "ignored">;
  /** Claims queued work at most five minutes old, once; never reclaims uncertain sends. */
  claimLogin(now: Date): Promise<{
    requestId: string;
    operatorId: string;
  } | null>;
  /** Persists only a digest, while the processing claim is still valid. */
  issueLink(
    requestId: string,
    linkHash: string,
    now: Date,
    expiresAt: Date,
  ): Promise<boolean>;
  /** Consumes the link once, replacing its digest with a distinct session digest. */
  exchangeLink(
    linkHash: string,
    sessionHash: string,
    now: Date,
    expiresAt: Date,
  ): Promise<{ operatorId: string } | null>;
  /**
   * Alta completada con el enlace de un solo uso que llegó a su WhatsApp: prueba
   * lo mismo que canjear el enlace de «Entrar», así que abre la sesión (ADR 0017).
   * También la abren «Entrar» y Entrar con Google (ADR 0020); varias sesiones
   * de la misma operadora pueden abrirse en el mismo minuto.
   * `identity` es el `sub` de Google que abrió la sesión web: la sesión solo
   * vale mientras esa identidad siga vinculada a la operadora.
   */
  openSignupSession(
    operatorId: string,
    sessionHash: string,
    now: Date,
    expiresAt: Date,
    identity?: string,
  ): Promise<boolean>;
  session(
    sessionHash: string,
    now: Date,
  ): Promise<{ operatorId: string; identity?: string } | null>;
  revoke(sessionHash: string): Promise<void>;
}
