import {
  type AppEvent,
  type NotificationPreferences,
  formatPesos,
} from "@encorto/domain";
import type {
  DeviceStore,
  PushMessage,
  PushSender,
} from "../ports/device-store.js";
import type { EventOutbox } from "../ports/event-outbox.js";

// Push desde el worker (DECISIONS.md, D5): reclama eventos del outbox una sola
// vez, aplica las preferencias de cada operadora, busca sus dispositivos y
// manda por Expo en lotes de 100. DeviceNotRegistered (en el ticket o en el
// recibo) borra el token. El texto nunca lleva el teléfono del paciente;
// «¡Ya cayó!» lleva alias e importe.

const EXPO_BATCH = 100;
const CLAIM_LIMIT = 100;
/** Expo publica el recibo unos minutos después del ticket. */
export const RECEIPT_DELAY_MS = 15 * 60_000;
const MAX_PENDING_RECEIPTS = 10_000;

type Content = {
  pref: keyof NotificationPreferences;
  title: string;
  body: string;
  data: Record<string, string>;
};

const STATUS_TEXT: Partial<Record<string, string>> = {
  offered: "enviado al paciente",
  pending: "esperando el pago",
  expired: "venció sin pago",
  rejected: "rechazado",
  cancelled: "cancelado",
  unknown: "en revisión",
};

/** Texto del push de un evento, o null si ese evento no avisa. */
export function pushContent(event: AppEvent): Content | null {
  const base = { type: event.type, eventId: event.id };
  switch (event.type) {
    case "payment.verified":
      return {
        pref: "paymentVerified",
        title: "¡Ya cayó!",
        body: `${event.data.alias} · $${formatPesos(event.data.amountMinor)} MXN verificado.`,
        data: { ...base, chargeId: event.data.chargeId },
      };
    case "charge.updated": {
      // El verificado ya avisa con «¡Ya cayó!».
      const text = STATUS_TEXT[event.data.status];
      if (!text) return null;
      return {
        pref: "chargeUpdated",
        title: "Cobro actualizado",
        body: `Cobro ${event.data.chargeId}: ${text}.`,
        data: { ...base, chargeId: event.data.chargeId },
      };
    }
    case "plan.created":
      return {
        pref: "planCreated",
        title: "Plan por aprobar",
        body: `Tienes un plan con ${event.data.steps} ${event.data.steps === 1 ? "paso" : "pasos"} esperando tu «Sí».`,
        data: { ...base, planId: event.data.planId },
      };
    case "chat.message":
      // Lo que ella misma escribió no se le avisa.
      if (event.data.role !== "asistente") return null;
      return {
        pref: "chatMessage",
        title: "En Corto",
        body: "Te respondió el asistente.",
        data: { ...base, messageId: event.data.messageId },
      };
    default:
      return null;
  }
}

export type PushDeliveryDeps = {
  outbox: EventOutbox;
  /** DeviceStore del consultorio (o el mismo para todos). */
  devices: (businessId: string) => DeviceStore | Promise<DeviceStore>;
  sender: PushSender;
  now: () => Date;
  onError?: () => void;
};

type Outgoing = { message: PushMessage; store: DeviceStore };
type PendingReceipt = { token: string; store: DeviceStore; dueAt: number };

/**
 * Paso del worker. `run` reclama, manda y revisa recibos vencidos; devuelve
 * cuántos push salieron. Los recibos viven en memoria: si el worker se
 * reinicia se pierden y el token se limpia en el siguiente ticket fallido.
 */
export function createPushDelivery(d: PushDeliveryDeps) {
  const receipts = new Map<string, PendingReceipt>();

  const recipients = async (event: AppEvent, content: Content) => {
    const store = await d.devices(event.businessId);
    const devices = await store.forEvent(event.businessId, event.operatorId);
    const prefs = new Map<string, NotificationPreferences>();
    const seen = new Set<string>();
    const out: Outgoing[] = [];
    for (const device of devices) {
      // Defensa en profundidad: nunca a otro consultorio ni a otra operadora.
      if (device.businessId !== event.businessId) continue;
      if (event.operatorId && device.operatorId !== event.operatorId) continue;
      if (seen.has(device.expoToken)) continue;
      let pref = prefs.get(device.operatorId);
      if (!pref) {
        pref = await store.preferences(device.operatorId);
        prefs.set(device.operatorId, pref);
      }
      if (!pref[content.pref]) continue;
      seen.add(device.expoToken);
      out.push({
        message: {
          to: device.expoToken,
          title: content.title,
          body: content.body,
          data: content.data,
        },
        store,
      });
    }
    return out;
  };

  const send = async (batch: Outgoing[]) => {
    const tickets = await d.sender.send(batch.map((o) => o.message));
    const now = d.now().getTime();
    for (const [i, ticket] of tickets.entries()) {
      const store = (
        batch[i]?.message.to === ticket.to
          ? batch[i]
          : batch.find((o) => o.message.to === ticket.to)
      )?.store;
      if (!store) continue;
      if (ticket.status === "invalid_token")
        await store.invalidate(ticket.to).catch(() => d.onError?.());
      else if (
        ticket.status === "ok" &&
        d.sender.receipts &&
        receipts.size < MAX_PENDING_RECEIPTS
      )
        receipts.set(ticket.ticketId, {
          token: ticket.to,
          store,
          dueAt: now + RECEIPT_DELAY_MS,
        });
    }
  };

  const checkReceipts = async () => {
    if (!d.sender.receipts || receipts.size === 0) return;
    const now = d.now().getTime();
    const due = [...receipts].filter(([, r]) => r.dueAt <= now).slice(0, 1000);
    if (due.length === 0) return;
    const results = await d.sender.receipts(due.map(([id]) => id));
    for (const result of results) {
      const pending = receipts.get(result.ticketId);
      if (!pending) continue;
      receipts.delete(result.ticketId);
      if (result.status === "invalid_token")
        await pending.store
          .invalidate(pending.token)
          .catch(() => d.onError?.());
    }
    // Sin recibo una hora después: Expo ya no lo tiene, se olvida.
    for (const [id, r] of due)
      if (r.dueAt + 3_600_000 <= now) receipts.delete(id);
  };

  return {
    pendingReceipts: () => receipts.size,
    async run(): Promise<number> {
      const events = await d.outbox.claimForPush(d.now(), CLAIM_LIMIT);
      const outgoing: Outgoing[] = [];
      for (const event of events) {
        const content = pushContent(event);
        if (!content) continue;
        try {
          outgoing.push(...(await recipients(event, content)));
        } catch {
          // Un consultorio con falla no frena el push de los demás.
          d.onError?.();
        }
      }
      for (let i = 0; i < outgoing.length; i += EXPO_BATCH) {
        try {
          await send(outgoing.slice(i, i + EXPO_BATCH));
        } catch {
          d.onError?.();
        }
      }
      await checkReceipts().catch(() => d.onError?.());
      return outgoing.length;
    },
  };
}
