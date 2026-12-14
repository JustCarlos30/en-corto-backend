// Composición de /v1 para entrar, alta, dispositivos y preferencias. main.ts
// la llama con Mongo y la configuración ya leída; aquí no se lee nada del
// request. Ver docs/api/DECISIONS.md (D1-D3, D5).
import { operatorDirectory } from "@encorto/adapter-kapso";
import type { AppStores } from "@encorto/adapter-mongo";
import {
  type Account,
  type AccountStore,
  type IdentityDeps,
  type TestMode,
  canonicalWhatsAppPhone,
  normalizePhone,
  validOtpSecret,
} from "@encorto/application";
import type { V1Dependencies } from "../types.js";

type Env = Readonly<Record<string, string | undefined>>;

export type V1AuthInput = {
  mongo: AppStores;
  mode: TestMode;
  /** `cfg.business` del api (operadoras fijas, Kapso y secreto del webhook). */
  business: {
    businessId: string;
    phoneNumberId: string;
    phones: readonly string[];
    secret: string;
  };
  /** Cuentas (BUSINESS_SIGNUP=on): sin esto solo entran las operadoras fijas. */
  accounts?: AccountStore;
  /** `registry.add` del proceso para que una cuenta recién activada opere ya. */
  onActivated?: (account: Account) => void;
  env: Env;
  log?: (line: string) => void;
};

export type V1AuthDeps = Pick<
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
 * Operadora → consultorio y teléfono (10 dígitos), revalidada en cada
 * petición: fija de la configuración → consultorio de la plataforma; cuenta
 * activa → su `businessId`. Prospectos y cuentas dadas de baja → null.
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
  return {
    async resolve(operatorId) {
      const phone = fixed.get(operatorId);
      if (phone) {
        const local = normalizePhone(phone);
        return local ? { businessId: business.businessId, phone: local } : null;
      }
      const account = await accounts?.get(operatorId);
      if (account?.status !== "activa" || !account.businessId) return null;
      const local = normalizePhone(account.phone);
      return local ? { businessId: account.businessId, phone: local } : null;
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

/** Lee APP_OTP_SECRET, APP_RATE_SECRET y KAPSO_TEMPLATE_OTP. */
export function readV1AuthEnv(env: Env, fallbackRateSecret: string) {
  const otpSecret = env.APP_OTP_SECRET?.trim();
  if (!validOtpSecret(otpSecret)) throw new Error("Revisa APP_OTP_SECRET");
  const rateSecret = env.APP_RATE_SECRET?.trim() || fallbackRateSecret;
  if (Buffer.byteLength(rateSecret) < 16)
    throw new Error("Revisa APP_RATE_SECRET");
  const template = env.KAPSO_TEMPLATE_OTP?.trim();
  if (template && !/^[a-z0-9_]{1,512}$/.test(template))
    throw new Error("Revisa KAPSO_TEMPLATE_OTP");
  return { otpSecret, rateSecret, canSend: Boolean(template) };
}

/** Núcleo de /v1 (sesiones, operadoras, topes) y los recursos de esta área. */
export async function composeV1Auth(input: V1AuthInput): Promise<V1AuthDeps> {
  const { otpSecret, rateSecret, canSend } = readV1AuthEnv(
    input.env,
    input.business.secret,
  );
  const [appSessions, otp, devices, limiter] = await Promise.all([
    input.mongo.openAppSessionStore(),
    input.mongo.openOtpStore(),
    input.mongo.openDeviceStore(),
    input.mongo.openAppLimiter(rateSecret),
  ]);
  const operators = createOperatorResolver(input.business, input.accounts);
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
      canSend,
      identity,
      devices,
      ...(input.log ? { log: input.log } : {}),
    },
    ...(input.accounts
      ? {
          signup: {
            accounts: input.accounts,
            ...(input.onActivated ? { onActivated: input.onActivated } : {}),
          },
        }
      : {}),
    devices: { store: devices },
    notifications: { store: devices },
  };
}
