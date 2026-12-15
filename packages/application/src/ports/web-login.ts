// Entrar a la web con Google (ADR 0020).
//
// - La identidad es el claim `sub` de Google, nunca el correo. Del correo solo
//   se guarda la versión enmascarada (a***@gmail.com) para mostrarla.
// - Solo entran identidades ya vinculadas. La vinculación nueva se confirmaba
//   por WhatsApp y ya no existe; falta hacerla desde una sesión con código
//   (docs/deuda.md).
// - No se guardan tokens de Google: el login solo lee el id_token y lo descarta.

/** Vigencia del viaje a Google (state, nonce y PKCE). */
export const WEB_LINK_MS = 600_000;

/** Proveedor OpenID Connect (Google), code flow con PKCE, state y nonce. */
export interface GoogleLoginProvider {
  /** Audiencia esperada en el id_token (client_id del cliente OAuth). */
  clientId: string;
  authorizeUrl(input: {
    state: string;
    nonce: string;
    challenge: string;
  }): string;
  /**
   * Canjea el código en el token endpoint (TLS + client secret + PKCE) y
   * devuelve los claims del id_token sin interpretar. Quien llama los valida.
   */
  exchange(code: string, verifier: string): Promise<Record<string, unknown>>;
}

export type WebIdentityStatus =
  | "pending"
  | "active"
  | "rejected"
  | "revoked"
  | "superseded";

/**
 * Identidades web y solicitudes de login, a nivel plataforma (las operadoras
 * fijas y las cuentas propias comparten los operatorId de la plataforma).
 */
export interface WebLoginStore {
  /** Abre el viaje a Google: guarda state, cookie de vínculo, nonce y PKCE. */
  startLogin(
    request: {
      stateHash: string;
      bindingHash: string;
      nonceHash: string;
      verifier: string;
      expiresAt: Date;
    },
    now: Date,
  ): Promise<void>;
  /** Regreso de Google: state + cookie de vínculo, una sola vez y antes de vencer. */
  completeLogin(
    stateHash: string,
    bindingHash: string,
    now: Date,
  ): Promise<{
    nonceHash: string;
    verifier: string;
  } | null>;
  /** Operadora con esa identidad activa, o null. */
  activeOperator(sub: string): Promise<string | null>;
}
