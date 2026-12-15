// Composición de /v1 para entrar, alta, dispositivos y preferencias. main.ts
// la llama con Mongo y la configuración ya leída; aquí no se lee nada del
// request. Ver docs/api/DECISIONS.md (D1-D3, D5).
import { operatorDirectory } from "@encorto/adapter-kapso";
import type { AppStores } from "@encorto/adapter-mongo";
import {
  type Account,
  type AccountStore,
  canonicalWhatsAppPhone,
  googleOperatorId,
  type IdentityDeps,
  normalizePhone,
  type PlatformClabe,
  passwordAccountId,
  rateLimitedLog,
  type TestLoginUser,
  type TestMode,
  testLoginLinkDigest,
  validOtpSecret,
  type WebLoginStore,
} from "@encorto/application";
import type { V1Dependencies } from "../types.js";

type V1AuthInput = {
  mongo: AppStores;
  mode: TestMode;
  /** `cfg.business` del api (operadoras fijas, Kapso y secreto del webhook). */
  business: {
    businessId: string;
    phoneNumberId: string;
    phones: readonly string[];
    /** BUSINESS_OPERATOR_EMAILS: fijas que entran con Google (D19). */
    operatorEmails?: readonly string[];
    secret: string;
  };
  /** Cuentas (BUSINESS_SIGNUP=on): sin esto solo entran las operadoras fijas. */
  accounts?: AccountStore;
  /** `registry.add` del proceso para que una cuenta recién activada opere ya. */
  onActivated?: (account: Account) => void;
  /** PLATFORM_CLABE_SHA256: CLABE reservada de la plataforma (D22). */
  platformClabe?: PlatformClabe;
  /** Códigos de canje de Entrar con Google (D19). */
  googleLogin?: Pick<WebLoginStore, "takeExchange">;
  /**
   * `readApiV1Config(process.env)` (APP_OTP_SECRET, APP_RATE_SECRET y
   * TEST_LOGIN_USERS).
   */
  config: {
    otpSecret: string;
    rateSecret?: string;
    testLoginUsers?: readonly TestLoginUser[];
  };
  log?: (line: string) => void;
};

type V1AuthDeps = Pick<
  V1Dependencies,
  | "appSessions"
  | "operators"
  | "limiter"
  | "auth"
  | "signup"
  | "devices"
  | "notifications"
>;

/**
 * Operadora → consultorio y teléfono (10 dígitos, o "" si entra solo con
 * Google), revalidada en cada petición: fija de la configuración (teléfono o
 * correo) → consultorio de la plataforma; cuenta activa → su `businessId`.
 * Prospectos y cuentas dadas de baja → null.
 */
export function createOperatorResolver(
  business: V1AuthInput["business"],
  accounts?: AccountStore,
): V1Dependencies["operators"] {
  // Mismo id canónico que la entrada de WhatsApp con API_V1=on.
  const fixed = operatorDirectory(
    business.businessId,
    business.phoneNumberId,
    business.phones,
    { canonical: true },
  );
  const byEmail = new Set(
    (business.operatorEmails ?? []).map((email) =>
      googleOperatorId(business.businessId, email),
    ),
  );
  return {
    async resolve(operatorId) {
      const phone = fixed.get(operatorId);
      if (phone) {
        const local = normalizePhone(phone);
        return local ? { businessId: business.businessId, phone: local } : null;
      }
      if (byEmail.has(operatorId))
        return { businessId: business.businessId, phone: "" };
      const account = await accounts?.get(operatorId);
      if (account?.status !== "activa" || !account.businessId) return null;
      // Cuenta abierta con Google: sin teléfono (D19).
      const local = account.phone ? normalizePhone(account.phone) : "";
      return local !== null
        ? { businessId: account.businessId, phone: local }
        : null;
    },
  };
}

/**
 * operatorId de un teléfono de 10 dígitos: uno solo, sobre la forma canónica
 * (`52` + 10 dígitos, `canonicalWhatsAppPhone`). WhatsApp de México llega como
 * `52…` o `521…`; con API_V1=on la entrada de Kapso calcula el mismo id.
 */
export function phoneCandidates(
  business: V1AuthInput["business"],
): IdentityDeps["candidates"] {
  return (phone) => {
    const waPhone = canonicalWhatsAppPhone(phone);
    const [entry] = operatorDirectory(
      business.businessId,
      business.phoneNumberId,
      [waPhone],
      { canonical: true },
    );
    return entry ? [{ operatorId: entry[0], waPhone }] : [];
  };
}

/**
 * Entrar con correo (D23): solo con usuarios de prueba y alta abierta (la
 * cuenta del usuario de prueba es una cuenta propia, como la de Google). Sin
 * cuentas no hay a dónde entrar: queda apagado y se dice una vez al arrancar.
 */
export function composeTestLogin(
  input: Pick<V1AuthInput, "config" | "accounts" | "log"> & {
    business: Pick<V1AuthInput["business"], "businessId" | "operatorEmails">;
  },
) {
  const users = input.config.testLoginUsers ?? [];
  if (users.length === 0) return undefined;
  const log = input.log ?? ((line: string) => console.info(line));
  if (!input.accounts) {
    log(
      "api: TEST_LOGIN_USERS sin BUSINESS_SIGNUP=on; entrar con correo apagado",
    );
    return undefined;
  }
  log(`api: entrar con correo para ${users.length} usuario(s) de prueba`);
  const failed = rateLimitedLog(log);
  const businessId = input.business.businessId;
  const accounts = input.accounts;
  const fixedEmails = new Set(input.business.operatorEmails ?? []);
  return {
    users,
    accounts,
    accountId: (email: string) => passwordAccountId(businessId, email),
    // `linkTo` (D23): una operadora fija de BUSINESS_OPERATOR_EMAILS tiene id
    // por correo; una cuenta propia, la que marcó su login con Google.
    linked: async (user: TestLoginUser) => {
      if (!user.linkTo) return null;
      if (fixedEmails.has(user.linkTo))
        return googleOperatorId(businessId, user.linkTo);
      const account = await accounts.findTestLoginLink?.(
        testLoginLinkDigest(businessId, user.email),
      );
      return account?.operatorId ?? null;
    },
    // Sin correo, IP ni contraseña: solo que hubo intentos fallidos.
    failed: () => failed("password.failed", "api: password_login_failed"),
  };
}

/** Núcleo de /v1 (sesiones, operadoras, topes) y los recursos de esta área. */
export async function composeV1Auth(input: V1AuthInput): Promise<V1AuthDeps> {
  const { otpSecret } = input.config;
  if (!validOtpSecret(otpSecret)) throw new Error("Revisa APP_OTP_SECRET");
  // Sin APP_RATE_SECRET, las llaves de IP usan el secreto del webhook (como
  // `reserveExchange`).
  const rateSecret = input.config.rateSecret || input.business.secret;
  const [appSessions, otp, devices, limiter] = await Promise.all([
    input.mongo.openAppSessionStore(),
    input.mongo.openOtpStore(),
    input.mongo.openDeviceStore(),
    input.mongo.openAppLimiter(rateSecret),
  ]);
  const operators = createOperatorResolver(input.business, input.accounts);
  const password = composeTestLogin(input);
  const identity: IdentityDeps = {
    candidates: phoneCandidates(input.business),
    isOperator: async (id) => (await operators.resolve(id)) !== null,
    ...(input.accounts ? { accounts: input.accounts } : {}),
  };
  return {
    appSessions,
    operators,
    limiter,
    auth: {
      otp,
      otpSecret,
      preview: input.mode === "preview",
      identity,
      ...(input.googleLogin ? { google: input.googleLogin } : {}),
      ...(password ? { password } : {}),
      devices,
      ...(input.log ? { log: input.log } : {}),
    },
    ...(input.accounts
      ? {
          signup: {
            accounts: input.accounts,
            ...(input.onActivated ? { onActivated: input.onActivated } : {}),
            ...(input.platformClabe
              ? { platformClabe: input.platformClabe }
              : {}),
          },
        }
      : {}),
    devices: { store: devices },
    notifications: { store: devices },
  };
}
