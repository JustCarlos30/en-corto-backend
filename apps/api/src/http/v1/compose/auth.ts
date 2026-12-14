// Composición de /v1 para entrar, alta, dispositivos y preferencias. main.ts
// la llama con Mongo y la configuración ya leída; aquí no se lee nada del
// request. Ver docs/api/DECISIONS.md (D1-D3, D5).
import { operatorDirectory } from "@encorto/adapter-kapso";
import type { AppStores } from "@encorto/adapter-mongo";
import {
  type Account,
  type AccountStore,
  canonicalWhatsAppPhone,
  type IdentityDeps,
  normalizePhone,
  type TestMode,
  validOtpSecret,
} from "@encorto/application";
import type { V1Dependencies } from "../types.js";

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
  /** `readApiV1Config(process.env)` (APP_OTP_SECRET, APP_RATE_SECRET, KAPSO_TEMPLATE_OTP). */
  config: { otpSecret: string; rateSecret?: string; canSendOtp: boolean };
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

/** Núcleo de /v1 (sesiones, operadoras, topes) y los recursos de esta área. */
export async function composeV1Auth(input: V1AuthInput): Promise<V1AuthDeps> {
  const { otpSecret, canSendOtp: canSend } = input.config;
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
