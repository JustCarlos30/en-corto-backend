// Conexiones OAuth por empresa (ADR 0015).
//
// - Una app OAuth por proveedor (secreto en Secret Manager); una conexión por
//   empresa + modo + proveedor, con el refresh token cifrado por KMS.
// - El enlace de WhatsApp solo funciona en el navegador donde la operadora ya
//   entró (sesión de ADR 0002) y una sola vez; el regreso del proveedor exige
//   `state` + cookie de vínculo + PKCE.
// - El token nunca llega al LLM: las conexiones se exponen como skills de
//   solo lectura.

/** Nombre en WhatsApp → proveedor. Agregar uno exige un ADR y scopes de lectura. */
export const CONNECTION_PROVIDERS = { calendario: "google-calendar" } as const;
export type ConnectionProvider =
  (typeof CONNECTION_PROVIDERS)[keyof typeof CONNECTION_PROVIDERS];
export const providerLabel = (p: ConnectionProvider) =>
  Object.entries(CONNECTION_PROVIDERS).find(([, v]) => v === p)?.[0] ?? p;

/** Vigencia del enlace `Conectar` y de la ida y vuelta con el proveedor. */
export const CONNECTION_LINK_MS = 600_000;

export type Sealed = { ciphertext: string; key: string };

/** Cifra con datos asociados: un ciphertext de otra empresa no se descifra. */
export interface TokenCipher {
  seal(plaintext: string, aad: string): Promise<Sealed>;
  open(sealed: Sealed, aad: string): Promise<string>;
}

export type ConnectionStatus = "active" | "revoked" | "invalid";
export type ConnectionSummary = {
  provider: ConnectionProvider;
  account: string;
  scopes: string[];
  status: ConnectionStatus;
  connectedBy: string;
  connectedAt: string;
  /** Desconexión pedida desde el panel; el worker la revoca y la cierra. */
  closing?: boolean;
  /**
   * Cerrada aquí, pero el proveedor no confirmó la revocación: el permiso puede
   * seguir vivo en la cuenta y la operadora debe quitarlo a mano.
   */
  revokeUnconfirmed?: boolean;
};
export type StoredConnection = ConnectionSummary & { refreshToken?: Sealed };

export interface ConnectionStore {
  /** Emite un enlace de un solo uso (solo se guarda su hash). */
  issue(
    request: {
      tokenHash: string;
      operatorId: string;
      provider: ConnectionProvider;
      expiresAt: Date;
    },
    now: Date,
  ): Promise<void>;
  /**
   * issued → started, solo para la misma operadora y antes de vencer. Con
   * `sessionId` y `returnTo` es una solicitud de la app o el dashboard con
   * bearer (DECISIONS.md, D8): no se completa con cookie, sino con
   * `ConnectionReturnStore`.
   */
  start(
    tokenHash: string,
    operatorId: string,
    pending: {
      stateHash: string;
      bindingHash: string;
      verifier: string;
      sessionId?: string;
      returnTo?: AppConnectReturn;
    },
    now: Date,
  ): Promise<{ provider: ConnectionProvider } | null>;
  /**
   * started → done con state + cookie de vínculo; devuelve el verificador
   * PKCE. Nunca completa una solicitud con `returnTo` (las de bearer).
   */
  complete(
    stateHash: string,
    bindingHash: string,
    now: Date,
  ): Promise<{
    operatorId: string;
    provider: ConnectionProvider;
    verifier: string;
  } | null>;
  save(connection: StoredConnection): Promise<void>;
  get(provider: ConnectionProvider): Promise<StoredConnection | null>;
  rotate(provider: ConnectionProvider, refreshToken: Sealed): Promise<void>;
  /**
   * Pasa a revoked/invalid y borra el token cifrado. `revokeConfirmed: false`
   * deja constancia de que el proveedor no confirmó la revocación.
   */
  close(
    provider: ConnectionProvider,
    status: "revoked" | "invalid",
    by: string,
    now: Date,
    outcome?: { revokeConfirmed: boolean },
  ): Promise<boolean>;
  list(): Promise<ConnectionSummary[]>;
}

// ---------- Conectar con bearer (app móvil y dashboard), DECISIONS.md D8

/**
 * Adónde vuelve el navegador después de Google. Lista fija: el cliente elige
 * una llave, nunca una URL (sin redirección abierta).
 */
export const APP_CONNECT_RETURNS = ["web", "app", "app-link"] as const;
export type AppConnectReturn = (typeof APP_CONNECT_RETURNS)[number];
export const isAppConnectReturn = (v: unknown): v is AppConnectReturn =>
  typeof v === "string" &&
  (APP_CONNECT_RETURNS as readonly string[]).includes(v);

/** Código de Google cifrado con una llave que solo deriva quien tiene el ticket. */
export type SealedCode = { iv: string; data: string; tag: string };

/**
 * Regreso sin cookie de una solicitud con bearer. El código no se canjea en
 * el navegador: se guarda sellado hasta que la misma sesión que empezó lo
 * reclama con `binding` (que solo tiene esa sesión) y `ticket` (que solo
 * recibió el navegador que autorizó).
 */
export interface ConnectionReturnStore {
  /**
   * started (con `returnTo`, vigente) → `returned` con el código sellado y
   * una vigencia nueva, o → `done` si Google no dio código. Una sola vez.
   * Si la solicitud existe pero ya venció o se usó: `expired` (sin cambios).
   * null si el `state` no es de una solicitud con bearer.
   */
  capture(
    stateHash: string,
    outcome:
      | { ticketHash: string; code: SealedCode; expiresAt: Date }
      | "denied",
    now: Date,
  ): Promise<{
    provider: ConnectionProvider;
    returnTo: AppConnectReturn;
    result: "captured" | "denied" | "expired";
  } | null>;
  /**
   * returned → done, solo con el mismo state, ticket, binding, operadora,
   * sesión y proveedor, antes de vencer. Devuelve el verificador PKCE y el
   * código sellado, y los borra.
   */
  redeem(
    request: {
      stateHash: string;
      ticketHash: string;
      bindingHash: string;
      operatorId: string;
      sessionId: string;
      provider: ConnectionProvider;
    },
    now: Date,
  ): Promise<{ verifier: string; code: SealedCode } | null>;
}

/**
 * Cola de desconexiones del panel. Solo el worker descifra el token, así que
 * el API marca la conexión activa y el worker revoca ante el proveedor y la
 * cierra (`close` borra la marca). Sin colección nueva ni permisos de borrado.
 */
export interface ConnectionCloseQueue {
  /** Marca la conexión activa para desconectar; false si no hay activa. */
  requestClose(
    provider: ConnectionProvider,
    by: string,
    now: Date,
  ): Promise<boolean>;
  /** Conexiones activas con desconexión pedida (las más antiguas primero). */
  pendingClose(): Promise<{ provider: ConnectionProvider; by: string }[]>;
}
