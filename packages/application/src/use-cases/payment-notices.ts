import {
  type Charge,
  type DayTally,
  formatPesos,
  type PaymentStatus,
} from "@encorto/domain";
import type { EventOutbox } from "../ports/event-outbox.js";
import type { PaymentStore } from "../ports/payment-store.js";

// «¡Ya cayó!» y eventos de cobro que salen del worker (DECISIONS.md, D4 y D7).
//
// Un pago verificado por pey (webhook firmado + conciliación) queda con el
// aviso en `queued`. Aquí se reclama y:
//   1. se publica `charge.updated` y `payment.verified` en el outbox (SSE y
//      push a la app);
//   2. si está configurada, sale también la plantilla aprobada de WhatsApp
//      (KAPSO_TEMPLATE_YA_CAYO), aviso opcional a la profesional. Por WhatsApp
//      nunca hay texto libre.
// Sin outbox ni plantilla no hay canal: queda `pending`.
// Un cobro que no está `verified` nunca genera aviso.

/** Outbox del consultorio dueño de este PaymentStore. */
export type PaymentEvents = { outbox: EventOutbox; businessId: string };

/**
 * «¡Ya cayó!» por plantilla aprobada de WhatsApp (aviso opcional a la
 * profesional). `failed` = rechazada. `tally`: «Van X de N» de los cobros del
 * día del consultorio, ya incluyendo este pago (D34).
 */
export type YaCayoTemplate = (
  operatorId: string,
  charge: Charge,
  tally: DayTally,
) => Promise<"accepted" | "failed" | "unknown">;

/**
 * D34: «Van X de N» para la plantilla, o null si no se pudo contar (o el
 * store no cuenta). Siempre incluye este pago: al menos 1 confirmado y nunca
 * más confirmados que el total.
 */
export async function yaCayoTally(
  store: Pick<PaymentStore, "dayTally">,
  now: Date,
): Promise<DayTally | null> {
  try {
    if (!store.dayTally) return null;
    const tally = await store.dayTally(now);
    const confirmed = Math.max(1, Math.floor(tally.confirmed));
    const total = Math.max(confirmed, Math.floor(tally.total));
    return Number.isFinite(confirmed) && Number.isFinite(total)
      ? { confirmed, total }
      : null;
  } catch {
    return null;
  }
}

type PaymentNoticeDeps = {
  store: PaymentStore;
  now: () => Date;
  hasOperator: (id: string) => boolean;
  events?: PaymentEvents;
  template?: YaCayoTemplate;
  /**
   * D42: El Banco lo deja escrito en el chat de la app, una vez por pago. Sin
   * push (el de `payment.verified` ya sonó). Si falla, el aviso no se repite.
   */
  chat?: (charge: Charge, text: string) => Promise<void>;
};

/** D42: «¡Ya cayó!» como queda en el chat. Solo alias e importe. */
export const yaCayoChatText = (c: Pick<Charge, "patient" | "amountMinor">) =>
  `¡Ya cayó! ${c.patient.alias} pagó $${formatPesos(c.amountMinor)} y su cita quedó apartada.`;

/** Avisos por ciclo, para no acaparar el bucle del worker. */
const MAX_PER_TICK = 20;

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
  // Sin outbox no hay a dónde entregar los pendientes.
  if (!d.events) return;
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
    // Después del evento: un reintento nunca lo escribe dos veces.
    await d.chat?.(notice, yaCayoChatText(notice)).catch(() => undefined);
  }
  return announceWithoutChat(d, notice);
}

/**
 * El evento ya salió (push/SSE); por WhatsApp solo la plantilla aprobada, si
 * la hay. `accepted` = le llegó por algún canal.
 * Sin outbox ni plantilla no hay canal: queda `pending` (sin texto libre).
 */
async function announceWithoutChat(
  d: PaymentNoticeDeps,
  notice: Charge,
): Promise<boolean> {
  const viaApp = Boolean(d.events);
  let status: "accepted" | "unknown" | "pending" = viaApp
    ? "accepted"
    : "pending";
  try {
    // D34: sin el conteo del día no sale la plantilla (nunca un «Van X de N»
    // inventado); el push ya salió y el aviso se cierra como sin plantilla.
    const tally =
      d.template && d.hasOperator(notice.operatorId)
        ? await yaCayoTally(d.store, d.now())
        : null;
    if (d.template && tally) {
      status = "unknown";
      const sent = await d.template(notice.operatorId, notice, tally);
      status =
        sent === "accepted" || (sent === "failed" && viaApp)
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

/**
 * Aviso que quedó `pending` (sin canal, o de cuando había «Entrar» por WhatsApp).
 * Ya tuvo su evento (push/SSE) al verificarse: se cierra sin reintentar nada
 * por WhatsApp (ni texto ni plantilla en cada ciclo).
 */
async function deliverPending(d: PaymentNoticeDeps, notice: Charge) {
  await d.store.finishNotification(
    notice.id,
    isVerified(notice) ? "accepted" : "unknown",
  );
  return true;
}
