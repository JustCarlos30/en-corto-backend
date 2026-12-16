import { createExpoPushSender } from "@encorto/adapter-expo";
import { createKapsoYaCayoSender } from "@encorto/adapter-kapso";
import {
  createPushDelivery,
  type DeviceStore,
  type EventOutbox,
  type PaymentEvents,
  type PushSender,
  type TemplateBudget,
  templateAllowed,
  templateSpent,
  type YaCayoTemplate,
} from "@encorto/application";
import type { readAppPushConfig } from "@encorto/config";
import type { PaymentPorts } from "../payments/ports.js";

// Composición de eventos, push y «¡Ya cayó!» del worker (DECISIONS.md, D4,
// D5 y D7). main.ts solo llama a estas fábricas; ver el PR para el cableado.

type AppPushConfig = ReturnType<typeof readAppPushConfig>;

/**
 * «¡Ya cayó!» por plantilla aprobada de WhatsApp: aviso opcional a la
 * profesional, además del push. undefined (sin KAPSO_TEMPLATE_YA_CAYO, en
 * preview o sin llave de Kapso): solo el push.
 */
export function createYaCayoTemplate(options: {
  config: AppPushConfig;
  mode: "preview" | "live";
  apiKey?: string;
  phoneNumberId: string;
  /** Teléfono de WhatsApp de la operadora (registro o cuenta). */
  phoneOf: (operatorId: string) => Promise<string | undefined>;
  /**
   * D41: tope de la demo. Con la cuenta en el tope la plantilla no sale (el
   * push y el SSE ya salieron: el aviso se cierra como entregado por la app).
   */
  budget?: TemplateBudget;
}): YaCayoTemplate | undefined {
  const template = options.config.yaCayoTemplate;
  if (!template || options.mode !== "live" || !options.apiKey?.trim())
    return undefined;
  const send = createKapsoYaCayoSender({
    apiKey: options.apiKey,
    phoneNumberId: options.phoneNumberId,
    name: template.name,
    language: template.language,
  });
  return async (operatorId, charge, tally) => {
    // D41: «failed» con outbox cuenta como entregado por la app (push/SSE),
    // igual que una plantilla rechazada: no se reintenta.
    if (!(await templateAllowed(options.budget, operatorId))) return "failed";
    const phone = await options.phoneOf(operatorId).catch(() => undefined);
    if (!phone) return "failed";
    // D34: las 4 variables de `pago_confirmado`; el conteo lo hace el store
    // de cobros del consultorio (`dayTally`), no aquí.
    const result = await send(phone, {
      alias: charge.patient.alias,
      amount: templateAmount(charge.amountMinor),
      confirmed: tally.confirmed,
      total: tally.total,
    });
    // `unknown` pudo haber salido: también cuenta (mejor sobrar que faltar).
    if (result !== "failed") await templateSpent(options.budget, operatorId);
    return result;
  };
}

const wholePesos = new Intl.NumberFormat("es-MX", {
  maximumFractionDigits: 0,
});
const centPesos = new Intl.NumberFormat("es-MX", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
/** Importe para la plantilla: «$550», «$1,200» o «$550.50» (con centavos). */
export function templateAmount(amountMinor: number): string {
  return amountMinor % 100 === 0
    ? `$${wholePesos.format(amountMinor / 100)}`
    : `$${centPesos.format(amountMinor / 100)}`;
}

/**
 * Puertos opcionales de PaymentPorts para el consultorio `businessId`:
 * publicar `charge.updated`/`payment.verified` y la plantilla «¡Ya cayó!».
 */
export function paymentNoticePorts(options: {
  outbox?: EventOutbox;
  businessId: string;
  template?: YaCayoTemplate;
}): Pick<PaymentPorts, "events" | "yaCayoTemplate"> {
  const events: PaymentEvents | undefined = options.outbox
    ? { outbox: options.outbox, businessId: options.businessId }
    : undefined;
  return {
    ...(events ? { events } : {}),
    ...(options.template ? { yaCayoTemplate: options.template } : {}),
  };
}

/**
 * Push en preview: nada sale a Expo (como las plantillas y el código, que en
 * preview tampoco salen a WhatsApp). Acepta cada mensaje con un ticket local,
 * sin recibos, y deja una línea en el log con el tipo y cuántos dispositivos;
 * nunca el token ni el texto.
 */
export function createPreviewPushSender(
  log: (line: string) => void = console.log,
): PushSender {
  let n = 0;
  return {
    async send(messages) {
      const types = [
        ...new Set(messages.map((m) => m.data?.type ?? "aviso")),
      ].join(", ");
      log(
        `Push (preview): ${types} a ${messages.length} dispositivo(s), sin enviar a Expo.`,
      );
      return messages.map((m) => ({
        to: m.to,
        status: "ok" as const,
        ticketId: `preview-${++n}`,
      }));
    },
  };
}

/**
 * Paso de push para `runWorker({ processPush })`: corre como mucho cada
 * APP_PUSH_POLL_MS aunque el bucle del worker gire más rápido. Solo en live
 * habla con Expo; en preview usa `createPreviewPushSender`.
 */
export function createPushStep(options: {
  config: AppPushConfig;
  mode: "preview" | "live";
  outbox: EventOutbox;
  devices: (businessId: string) => DeviceStore | Promise<DeviceStore>;
  sender?: PushSender;
  now?: () => Date;
  onError?: () => void;
  log?: (line: string) => void;
}): () => Promise<void> {
  const now = options.now ?? (() => new Date());
  const sender =
    options.sender ??
    (options.mode === "live"
      ? createExpoPushSender(
          options.config.accessToken
            ? { accessToken: options.config.accessToken }
            : {},
        )
      : createPreviewPushSender(options.log));
  const delivery = createPushDelivery({
    outbox: options.outbox,
    devices: options.devices,
    sender,
    now,
    ...(options.onError ? { onError: options.onError } : {}),
  });
  let last = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | null = null;
  return () => {
    const t = now().getTime();
    if (running || t - last < options.config.pollMs)
      return running ?? Promise.resolve();
    last = t;
    running = delivery
      .run()
      .then(() => undefined)
      .finally(() => {
        running = null;
      });
    return running;
  };
}
