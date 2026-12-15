// Entrar a la web con Google (ADR 0020).
//
// - La identidad es el claim `sub` de Google, nunca el correo. Del correo solo
//   se guarda la versión enmascarada (a***@gmail.com) para mostrarla.
// - Entrar con Google es el login de la app y del dashboard (D19): el callback
//   entrega un código de canje de un solo uso y `POST /v1/auth/google/exchange`
//   lo cambia por tokens v1. Identidad vinculada → su operadora; correo de
//   BUSINESS_OPERATOR_EMAILS → operadora fija; si no, cuenta propia (alta).
// - No se guardan tokens de Google: el login solo lee el id_token y lo descarta.

/** Vigencia del viaje a Google (state, nonce y PKCE). */
export const WEB_LINK_MS = 600_000;

/** Vigencia del código de canje de un solo uso que sale del callback (D19). */
export const GOOGLE_EXCHANGE_MS = 60_000;

/**
 * A dónde vuelve el callback (D19): el dashboard (`/app/#login=…`) o la app
 * móvil (`encorto://login?…`). Nunca una URL libre.
 */
export type GoogleLoginClient = "dashboard" | "app";

/** Alcance de la sesión que abre el canje (D1). */
export type GoogleLoginScope = "operator" | "signup";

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
      /** Por omisión `dashboard`. */
      client?: GoogleLoginClient;
      /** Reto S256 del cliente (app): el canje exige su verificador. */
      clientChallenge?: string;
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
    client: GoogleLoginClient;
    clientChallenge?: string;
  } | null>;
  /** Operadora con esa identidad activa, o null. */
  activeOperator(sub: string): Promise<string | null>;
  /**
   * Vincula `sub` a la operadora (identidad activa). `taken` si esa cuenta de
   * Google o esa operadora ya tienen otra identidad activa.
   */
  link(
    identity: { sub: string; email: string; operatorId: string },
    now: Date,
  ): Promise<"linked" | "taken">;
  /** Guarda el código de canje (solo su digest) del callback. */
  issueExchange(
    exchange: {
      codeHash: string;
      operatorId: string;
      identity: string;
      scope: GoogleLoginScope;
      clientChallenge?: string;
      expiresAt: Date;
    },
    now: Date,
  ): Promise<void>;
  /**
   * Canjea el código una sola vez y antes de vencer. `clientChallenge` debe
   * coincidir exactamente con el guardado (o faltar en ambos lados).
   */
  takeExchange(
    codeHash: string,
    clientChallenge: string | undefined,
    now: Date,
  ): Promise<{
    operatorId: string;
    identity: string;
    scope: GoogleLoginScope;
  } | null>;
}
