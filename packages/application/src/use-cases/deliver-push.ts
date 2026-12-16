import {
  type AppEvent,
  formatPesos,
  type NotificationPreferences,
  type PatientAlertKind,
} from "@encorto/domain";
import type {
  DeviceStore,
  PushMessage,
  PushSender,
} from "../ports/device-store.js";
import type { EventOutbox } from "../ports/event-outbox.js";
import { businessTime } from "./patient-flow.js";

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

/**
 * `data` del push (contrato: `PushData` en docs/api/openapi.yaml). Solo el
 * tipo y el id que la app necesita para abrir la pantalla correcta.
 */
export type PushData =
  | { type: "payment.verified"; chargeId: string }
  | { type: "plan.created"; planId: string }
  | { type: "chat.message"; messageId: string }
  | {
      type: "patient.alert";
      chargeId: string;
      kind: PatientAlertKind;
      planId?: string;
    };

/**
 * Título y texto del push de cada aviso del flujo de cita. Sin nombre ni
 * teléfono del paciente: la app los muestra al abrir el cobro. La cita sin
 * confirmar (D30) lleva alias y hora, como «¡Ya cayó!»; nunca el teléfono.
 */
export const PATIENT_ALERT_PUSH: Readonly<
  Record<PatientAlertKind, { title: string; body: string }>
> = {
  payment_sent: {
    title: "Cobro enviado",
    body: "Un cliente eligió cómo pagar y ya le mandé su cobro CoDi.",
  },
  payment_failed: {
    title: "Cobro no enviado",
    body: "No pude mandarle el cobro a un cliente. No se cobró nada.",
  },
  payment_unknown: {
    title: "Revisa un cobro",
    body: "No sé si un cobro llegó a pey. No lo repitas; revísalo en la app.",
  },
  patient_message: {
    title: "Mensaje de un cliente",
    body: "Un cliente escribió y necesita tu respuesta.",
  },
  move_requested: {
    title: "Cambio de cita",
    body: "Un cliente quiere cambiar su cita. Escríbele para acordarlo.",
  },
  move_released: {
    title: "Cambio de cita sin confirmar",
    body: "Un cambio de cita venció o se rechazó; la cita sigue igual.",
  },
  attendance_confirmed: {
    title: "Asistencia confirmada",
    body: "Un cliente confirmó que viene a su cita.",
  },
  patient_unreachable: {
    title: "No le pude escribir a un cliente",
    body: "No te ha escrito en las últimas 24 horas y la plantilla aún no está aprobada. Pídele que te escriba al WhatsApp del negocio.",
  },
  payment_unanswered: {
    title: "Cobro sin pagar",
    body: "El cobro CoDi de un cliente venció sin pagarse. Decide si recordarle, cancelarlo o dejarlo así.",
  },
  // D30: el push lleva alias y hora (`unconfirmedPushBody`); este es el
  // respaldo si el evento llega sin ellos.
  appointment_unconfirmed: {
    title: "Cita sin confirmar",
    body: "Un cliente no ha confirmado su cita. ¿Le recuerdo, liberas el espacio o la dejas así?",
  },
};

/** «Ana no ha confirmado su cita de las 17:00. ¿Le recuerdo…?» (D30). */
export function unconfirmedPushBody(alias: string, appointmentAt: string) {
  return `${alias} no ha confirmado su cita de las ${businessTime(appointmentAt)}. ¿Le recuerdo, liberas el espacio o la dejas así?`;
}

type Content = {
  pref: keyof NotificationPreferences;
  title: string;
  body: string;
  data: PushData;
};

/**
 * Texto del push de un evento, o null si ese evento no avisa. Solo
 * «¡Ya cayó!», plan por aprobar, respuestas del asistente y avisos del flujo
 * de cita del paciente, cada uno con su preferencia. Nada de teléfonos ni CLABE: alias e importe ya los muestra la
 * app. `charge.updated`, `plan.updated` y `bank.updated` llegan solo por SSE
 * (`bank.updated` aún no tiene preferencia de push).
 */
export function pushContent(event: AppEvent): Content | null {
  switch (event.type) {
    case "payment.verified":
      return {
        pref: "paymentVerified",
        title: "¡Ya cayó!",
        body: `${event.data.alias} pagó $${formatPesos(event.data.amountMinor)}`,
        data: { type: "payment.verified", chargeId: event.data.chargeId },
      };
    case "plan.created":
      return {
        pref: "planCreated",
        title: "En Corto",
        body: "Tienes un plan por aprobar",
        data: { type: "plan.created", planId: event.data.planId },
      };
    case "chat.message":
      // Lo que ella misma escribió no se le avisa.
      if (event.data.role !== "asistente") return null;
      // D30: el mensaje del equipo que acompaña a un `patient.alert`.
      if (event.data.push === false) return null;
      return {
        pref: "chatMessage",
        title: "En Corto",
        body: "Te respondió el asistente.",
        data: { type: "chat.message", messageId: event.data.messageId },
      };
    case "patient.alert": {
      // «Mover cita» con plan: ya avisa `plan.created` («Tienes un plan por
      // aprobar»); no se manda un segundo push por lo mismo.
      if (event.data.kind === "move_requested" && event.data.planId)
        return null;
      const text = PATIENT_ALERT_PUSH[event.data.kind];
      if (!text) return null;
      const { alias, appointmentAt } = event.data;
      return {
        pref: "patientAlert",
        title: text.title,
        body:
          event.data.kind === "appointment_unconfirmed" &&
          alias &&
          appointmentAt &&
          Number.isFinite(Date.parse(appointmentAt))
            ? unconfirmedPushBody(alias, appointmentAt)
            : text.body,
        data: {
          type: "patient.alert",
          chargeId: event.data.chargeId,
          kind: event.data.kind,
          ...(event.data.planId ? { planId: event.data.planId } : {}),
        },
      };
    }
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
