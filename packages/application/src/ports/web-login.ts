// Entrar a la web con Google (ADR 0020).
//
// - La identidad es el claim `sub` de Google, nunca el correo. Del correo solo
//   se guarda la versión enmascarada (a***@gmail.com) para mostrarla.
// - Una identidad Google se liga a una operadora solo si lo confirma desde su
//   WhatsApp: el enlace de «Vincular Google» deja la vinculación pendiente y
//   solo su «Sí vincular» la activa. Un enlace interceptado nunca basta.
// - No se guardan tokens de Google: el login solo lee el id_token y lo descarta.

/** Vigencia del enlace de «Vincular Google», del viaje a Google y de la confirmación. */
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

/** Vinculación ya confirmada (para «Vincular Google» cuando ya hay una). */
export type ActiveWebIdentity = { email: string; since: Date };

/**
 * Identidades web y solicitudes de login, a nivel plataforma (las operadoras
 * fijas y las cuentas propias comparten los operatorId de la plataforma).
 */
export interface WebLoginStore {
  /**
   * Enlace de un uso de «Vincular Google»; solo se guarda su hash. Solo el
   * último enlace emitido a la operadora sirve: uno nuevo deja sin efecto a
   * los anteriores (startLogin los rechaza).
   */
  issueLink(
    link: { tokenHash: string; operatorId: string; expiresAt: Date },
    now: Date,
  ): Promise<void>;
  /**
   * Abre el viaje a Google. Con `tokenHash` consume el enlace de vinculación
   * (una vez, antes de vencer) y hereda su operadora; sin él es un login.
   * null si el enlace no existe, ya se usó o venció.
   */
  startLogin(
    request: {
      tokenHash?: string;
      stateHash: string;
      bindingHash: string;
      nonceHash: string;
      verifier: string;
      expiresAt: Date;
    },
    now: Date,
  ): Promise<{ operatorId?: string } | null>;
  /** Regreso de Google: state + cookie de vínculo, una sola vez y antes de vencer. */
  completeLogin(
    stateHash: string,
    bindingHash: string,
    now: Date,
  ): Promise<{
    operatorId?: string;
    nonceHash: string;
    verifier: string;
  } | null>;
  /** Operadora con esa identidad activa, o null. */
  activeOperator(sub: string): Promise<string | null>;
  active(operatorId: string): Promise<ActiveWebIdentity | null>;
  /**
   * Deja pendiente la vinculación de `sub` a la operadora (reemplaza otra
   * pendiente suya). `linked` si ya era suya; `taken` si es de otra. `code`
   * es el código corto que ve en su pantalla y que repite la confirmación.
   */
  propose(
    identity: {
      operatorId: string;
      sub: string;
      email: string;
      code: string;
      expiresAt: Date;
    },
    now: Date,
  ): Promise<"pending" | "linked" | "taken">;
  /** Siguiente confirmación por enviar por WhatsApp; se reclama una sola vez. */
  claimPrompt(now: Date): Promise<{
    id: string;
    operatorId: string;
    email: string;
    code?: string;
  } | null>;
  /**
   * Respuesta de la operadora a su confirmación ya enviada y vigente. Al
   * aceptar, la nueva identidad reemplaza a la activa anterior.
   *
   * `promptId` (botón de esa confirmación) ata la respuesta a ese mensaje: si
   * ya no es la pendiente vigente, `stale` y la pendiente se rechaza. Sin él
   * (texto «Sí vincular»), un Sí también es `stale` si en la ventana se le
   * mandó más de una confirmación: no se sabe a cuál responde.
   */
  answer(
    operatorId: string,
    accept: boolean,
    now: Date,
    promptId?: string,
  ): Promise<
    | { status: "active" | "rejected"; email: string }
    | "none"
    | "taken"
    | "stale"
  >;
  /** Quita la identidad activa (y cualquier pendiente); devuelve su correo enmascarado. */
  unlink(operatorId: string, now: Date): Promise<string | null>;
}
