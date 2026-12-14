// Composición del envío de códigos para entrar a la app (docs/api/DECISIONS.md
// D2): el api encola en `app_otp`; el worker reclama, guarda el HMAC y manda
// la plantilla de autenticación de WhatsApp. main.ts agrega el paso al bucle.
import { createKapsoOtpSender } from "@encorto/adapter-kapso";
import type { AppStores } from "@encorto/adapter-mongo";
import {
  type OtpSender,
  type OtpStore,
  type TestMode,
  deliverNextOtp,
  validOtpSecret,
} from "@encorto/application";

type Env = Readonly<Record<string, string | undefined>>;

/** Paso del bucle: true si mandó (o intentó) un código. */
export type OtpStep = () => Promise<boolean>;

/** Máximo de códigos por vuelta: un pico de pedidos no frena lo demás. */
const PER_TICK = 10;

export function otpStep(deps: {
  otp: OtpStore;
  sender: OtpSender;
  secret: string;
  now?: () => Date;
}): OtpStep {
  const now = deps.now ?? (() => new Date());
  return async () => {
    let worked = false;
    for (let i = 0; i < PER_TICK; i++) {
      if (!(await deliverNextOtp({ ...deps, now }))) break;
      worked = true;
    }
    return worked;
  };
}

/**
 * undefined en preview (ahí el api genera el código) o sin plantilla
 * aprobada (KAPSO_TEMPLATE_OTP vacía: el api responde 503).
 */
export async function composeOtpDelivery(input: {
  mongo: Pick<AppStores, "openOtpStore">;
  mode: TestMode;
  /** `cfg.business` del worker en live (trae `apiKey`). */
  business: { phoneNumberId: string; apiKey?: string } | undefined;
  env: Env;
}): Promise<OtpStep | undefined> {
  const template = input.env.KAPSO_TEMPLATE_OTP?.trim();
  if (input.mode !== "live" || !template || !input.business?.apiKey)
    return undefined;
  const secret = input.env.APP_OTP_SECRET?.trim();
  if (!validOtpSecret(secret)) throw new Error("Revisa APP_OTP_SECRET");
  const sender = createKapsoOtpSender({
    apiKey: input.business.apiKey,
    phoneNumberId: input.business.phoneNumberId,
    language: input.env.KAPSO_TEMPLATE_LANGUAGE?.trim() || "es_MX",
    template,
  });
  return otpStep({ otp: await input.mongo.openOtpStore(), sender, secret });
}
