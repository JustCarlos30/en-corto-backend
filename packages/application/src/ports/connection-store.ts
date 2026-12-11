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
  /** issued → started, solo para la misma operadora y antes de vencer. */
  start(
    tokenHash: string,
    operatorId: string,
    pending: { stateHash: string; bindingHash: string; verifier: string },
    now: Date,
  ): Promise<{ provider: ConnectionProvider } | null>;
  /** started → done con state + cookie de vínculo; devuelve el verificador PKCE. */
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
