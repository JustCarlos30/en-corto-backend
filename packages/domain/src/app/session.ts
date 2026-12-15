// Sesiones de la app (móvil y web) por API v1. «Tu número es tu cuenta»: la
// identidad es el teléfono verificado con un código de WhatsApp (OTP).
// Ver docs/api/DECISIONS.md (D1 y D2).

/** Vigencia del token de acceso (opaco, guardado como digest). */
export const APP_ACCESS_MS = 15 * 60_000;
/** Vigencia del token de renovación; rota en cada uso. */
export const APP_REFRESH_MS = 30 * 24 * 60 * 60_000;
/** Vigencia del código de WhatsApp. */
export const OTP_MS = 5 * 60_000;
/** Intentos de verificación por código antes de bloquearlo. */
export const OTP_MAX_ATTEMPTS = 5;
/** Espera mínima entre dos códigos al mismo teléfono. */
export const OTP_RESEND_MS = 60_000;
export const OTP_LENGTH = 6;

/**
 * `signup`: teléfono verificado sin cuenta activa (solo puede usar /signup,
 * /auth/logout y /auth/sessions). `operator`: cuenta activa con consultorio.
 */
export type AppSessionScope = "signup" | "operator";

export type AppSession = {
  id: string;
  /** Todas las rotaciones de un mismo inicio de sesión comparten familia. */
  familyId: string;
  operatorId: string;
  /** 10 dígitos, normalizado. */
  phone: string;
  scope: AppSessionScope;
  /** Nombre que manda el cliente («iPhone de Ana»); solo para mostrar. */
  label?: string;
  /** `password`: abierta con correo y contraseña de un usuario de prueba (D23). */
  via?: "password";
  createdAt: string;
  lastUsedAt: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
  revokedAt?: string;
};

/** Quién llama, ya autenticado (cookie del panel o bearer de la app). */
export type AppPrincipal = {
  operatorId: string;
  phone: string;
  scope: AppSessionScope;
  /** Sesión de la app; undefined si entró con la cookie del panel. */
  sessionId?: string;
};

/** Código de 6 dígitos tal cual lo escribe la persona. */
export const validOtpCode = (code: unknown): code is string =>
  typeof code === "string" && new RegExp(`^\\d{${OTP_LENGTH}}$`).test(code);

/** Token opaco de la app: 32 bytes en base64url (43 caracteres). */
export const validAppToken = (token: unknown): token is string =>
  typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
