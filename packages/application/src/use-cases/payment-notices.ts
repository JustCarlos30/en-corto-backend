import { type Charge, type PaymentStatus, formatPesos } from "@encorto/domain";
import type { EventOutbox } from "../ports/event-outbox.js";
import type { PaymentStore } from "../ports/payment-store.js";

// «¡Ya cayó!» y eventos de cobro que salen del worker (DECISIONS.md, D4 y D7).
//
// Un pago verificado por pey (webhook firmado + conciliación) queda con el
// aviso en `queued`. Aquí se reclama y:
//   1. se publica `charge.updated` y `payment.verified` en el outbox (SSE y
//      push a la app), siempre, con o sin sesión de WhatsApp;
//   2. por WhatsApp: texto libre si la operadora tiene sesión «Entrar»
//      vigente; si no, la plantilla aprobada (KAPSO_TEMPLATE_YA_CAYO) cuando
//      está configurada; si tampoco, queda `pending` y sale en su próximo
//      «Entrar». Nunca se descarta en silencio.
// Un cobro que no está `verified` nunca genera aviso.

/** Outbox del consultorio dueño de este PaymentStore. */
export type PaymentEvents = { outbox: EventOutbox; businessId: string };

/**
 * «¡Ya cayó!» por plantilla aprobada de WhatsApp, para cuando la operadora no
 * tiene sesión abierta. `failed` = rechazada (sigue pendiente del «Entrar»).
 */
export type YaCayoTemplate = (
  operatorId: string,
  charge: Charge,
) => Promise<"accepted" | "failed" | "unknown">;

export type PaymentNoticeDeps = {
  store: PaymentStore;
  now: () => Date;
  hasOperator: (id: string) => boolean;
  notify: (operatorId: string, id: string, text: string) => Promise<void>;
  simulated: boolean;
  events?: PaymentEvents;
  template?: YaCayoTemplate;
};

/** Avisos por ciclo, para no acaparar el bucle del worker. */
const MAX_PER_TICK = 20;

export const yaCayoText = (charge: Charge, simulated: boolean) =>
  `${simulated ? "SIMULACIÓN: " : ""}¡Ya cayó! Cobro ${charge.id}, $${formatPesos(charge.amountMinor)} MXN verificado. Consulta Agenda para ver el total.`;

const isVerified = (
  charge: Charge,
): charge is Charge & { verifiedAt: string } =>
  charge.status === "verified" && typeof charge.verifiedAt === "string";

/** `charge.updated` del cobro: solo IDs y estado. */
export async function publishChargeUpdate(
  events: PaymentEvents,
  charge: Pick<Charge, "id" | "operatorId">,
  status: PaymentStatus,
  now: Date,
): Promise<void> {
  await events.outbox.publish(
    {
      businessId: events.businessId,
      operatorId: charge.operatorId,
      type: "charge.updated",
      data: { chargeId: charge.id, status },
    },
    now,
  );
}

/** Reclama y entrega los avisos de pagos verificados y los pendientes. */
export async function deliverPaymentNotices(
  d: PaymentNoticeDeps,
): Promise<void> {
  for (let i = 0; i < MAX_PER_TICK; i++) {
    const notice = await d.store.notification(d.now());
    if (!notice || !(await announce(d, notice))) break;
  }
  for (let i = 0; i < MAX_PER_TICK; i++) {
    const notice = await d.store.pendingNotification(d.now());
    if (!notice || !(await deliverPending(d, notice))) break;
  }
}

/** Pago recién verificado: evento siempre, WhatsApp como se pueda. */
async function announce(d: PaymentNoticeDeps, notice: Charge) {
  if (!isVerified(notice)) {
    await d.store.finishNotification(notice.id, "unknown");
    return true;
  }
  if (d.events) {
    try {
      // charge.updated primero: si payment.verified falla y se reintenta,
      // lo repetido es el estado (inofensivo), no el «¡Ya cayó!».
      await publishChargeUpdate(d.events, notice, "verified", d.now());
      await d.events.outbox.publish(
        {
          businessId: d.events.businessId,
          operatorId: notice.operatorId,
          type: "payment.verified",
          data: {
            chargeId: notice.id,
            amountMinor: notice.amountMinor,
            alias: notice.patient.alias,
            verifiedAt: notice.verifiedAt,
          },
        },
        d.now(),
      );
    } catch {
      // Sin evento no hay push: vuelve a la cola y se reintenta el siguiente ciclo.
      await d.store.finishNotification(notice.id, "queued");
      return false;
    }
  }
  let status: "accepted" | "unknown" | "pending" = "pending";
  try {
    const operator = notice.operatorId;
    if (
      d.hasOperator(operator) &&
      (await d.store.canNotify(operator, d.now()))
    ) {
      status = "unknown";
      await d.notify(operator, notice.id, yaCayoText(notice, d.simulated));
      status = "accepted";
    } else if (d.template && d.hasOperator(operator)) {
      status = "unknown";
      const sent = await d.template(operator, notice);
      // Rechazada por WhatsApp: no salió, espera su próximo «Entrar».
      status =
        sent === "accepted"
          ? "accepted"
          : sent === "failed"
            ? "pending"
            : "unknown";
    }
  } finally {
    await d.store.finishNotification(notice.id, status);
  }
  return true;
}

/** Aviso que esperaba a WhatsApp: la operadora acaba de «Entrar». */
async function deliverPending(d: PaymentNoticeDeps, notice: Charge) {
  if (!isVerified(notice)) {
    await d.store.finishNotification(notice.id, "unknown");
    return true;
  }
  if (!d.hasOperator(notice.operatorId)) {
    await d.store.finishNotification(notice.id, "pending");
    // Sin operadora en el registro volvería a salir el mismo: hasta el siguiente ciclo.
    return false;
  }
  let status: "accepted" | "unknown" = "unknown";
  try {
    await d.notify(
      notice.operatorId,
      notice.id,
      yaCayoText(notice, d.simulated),
    );
    status = "accepted";
  } finally {
    await d.store.finishNotification(notice.id, status);
  }
  return true;
}
