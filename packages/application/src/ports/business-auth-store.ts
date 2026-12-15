export type BusinessUsage = {
  templateRequests: number;
  acceptedTemplates: number;
  replies: number;
};

/**
 * Tope de Entrar con Google (/login/start y /login/callback), ligado a un
 * negocio y modo. Ya no hay sesión web por cookie ni enlaces de «Entrar» por
 * WhatsApp (D19): la operadora entra a /v1 con bearer.
 */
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
}
