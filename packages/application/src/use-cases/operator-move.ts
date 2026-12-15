// La operadora mueve una cita por su cuenta (`Mover <id> | <fecha>` desde un
// formulario o el asistente), sin que el paciente lo haya pedido. Regla y
// motivos: docs/api/DECISIONS.md, D17. El cambio del paciente («Mover cita»
// del flujo de cita) sigue en `moveAppointment` + `store.reschedule`.
//
// Seguridad del dinero: mover solo cambia la fecha. Nunca crea, cancela ni
// repite un cobro en pey; los estados en que eso haría falta se rechazan.
import type { Charge, FlowStep, PaymentStatus } from "@encorto/domain";
import { formatWhen } from "../operations/handlers/drafts.js";
import type { PatientSender } from "../ports/patient-sender.js";
import type { PatientWindow } from "../ports/patient-window.js";
import type { PaymentStore } from "../ports/payment-store.js";
import { promptFor } from "./patient-flow.js";
import { messageRecipient } from "./patient-message.js";

/**
 * Estados del cobro con los que la operadora puede mover la cita: sin cobro
 * en pey todavía (`offered`), con un cobro ya emitido que se conserva tal cual
 * (`pending`), con un cobro que ya no corre (`expired`, `rejected`) o pagada
 * (`verified`). `draft`, `sending`, `unknown` y `cancelled` se rechazan.
 */
export const OPERATOR_MOVE_STATUSES: readonly PaymentStatus[] = [
  "offered",
  "pending",
  "expired",
  "rejected",
  "verified",
];

/** Pasos del flujo que esperan una respuesta sobre el cambio de horario. */
const MOVE_TALK: readonly FlowStep[] = ["reschedule", "moving", "handoff"];

/**
 * Por qué la operadora no puede mover esa cita a `at`, o null. Lo usan
 * proponer (api y asistente) y ejecutar (worker), que vuelve a revisarlo con
 * el cobro recién leído.
 */
export function operatorMoveProblem(
  charge: Charge | null,
  at: string,
  operatorId: string,
  now: Date,
): string | null {
  const when = Date.parse(at);
  if (!Number.isFinite(when) || when <= now.getTime())
    return "la nueva fecha de la cita ya pasó";
  if (!charge || charge.operatorId !== operatorId)
    return "esa cita no existe o no es tuya";
  if (charge.status === "cancelled" || charge.attendance === "cancelled")
    return "esa cita está cancelada";
  if (charge.attendance !== "scheduled")
    return "esa cita ya se cerró (se registró si asistió o faltó); no se puede mover";
  if (charge.status === "draft")
    return "esa cita todavía es un borrador sin aprobar; no se puede mover";
  if (charge.status === "sending")
    return "el cobro CoDi de esa cita se está enviando a pey en este momento; espera unos minutos para moverla";
  if (charge.status === "unknown")
    return "no se sabe si el cobro CoDi de esa cita llegó a pey; revísalo antes de moverla para no cobrar dos veces";
  if (!OPERATOR_MOVE_STATUSES.includes(charge.status))
    return "esa cita no se puede mover en su estado actual";
  if (Date.parse(charge.appointmentAt) === when)
    return "esa cita ya está en esa fecha y hora";
  return null;
}

/**
 * Paso del flujo de cita después de que la operadora mueve la cita. El cobro
 * no cambia: pagada sigue pagada (y espera el recordatorio de la fecha nueva),
 * una oferta sin pagar conserva su oferta y un cobro emitido sigue esperando
 * su pago. Lo mismo hace Mongo en `moveByOperator` (flow.ts).
 */
export function stepAfterOperatorMove(c: Charge): FlowStep | undefined {
  const step = c.flow?.step;
  if (!step) return undefined;
  if (c.status === "verified") {
    // Sin comprobante todavía: lo manda el worker (ya con la fecha nueva).
    if (step === "waiting") return "waiting";
    // Cerrada por la BAJA del paciente (sin confirmar asistencia): se queda así.
    if (step === "closed" && c.flow?.confirmed !== "yes") return "closed";
    return "paid";
  }
  if (MOVE_TALK.includes(step))
    return c.status === "offered" ? "offer" : "waiting";
  return step;
}

export type OperatorMoveDeps = {
  store: Pick<PaymentStore, "get" | "moveByOperator" | "patients">;
  now: () => Date;
  simulated: boolean;
  /** Para avisarle al paciente; sin esto no se le escribe. */
  send?: PatientSender;
  /** Ventana de 24 h de WhatsApp con el paciente (`patient_inbox`). */
  window?: PatientWindow;
  /** Crea el evento de la fecha nueva en el calendario conectado. */
  calendar?: (c: Charge) => Promise<string>;
};

const LATER = "Avísale tú del nuevo horario.";

/**
 * Worker: ejecuta un `move` aprobado que propuso la operadora. Revisa todo de
 * nuevo, cambia la fecha con una sola escritura atómica, agenda el evento si
 * hay calendario y le avisa al paciente solo si se puede (mensaje libre dentro
 * de la ventana de 24 h). Si no se le pudo avisar, el resultado lo dice.
 */
export async function moveByOperator(
  d: OperatorMoveDeps,
  step: { chargeId: string; at: string },
  operatorId: string,
): Promise<string> {
  const now = d.now();
  const before = await d.store.get(step.chargeId).catch(() => null);
  const problem = operatorMoveProblem(before, step.at, operatorId, now);
  if (problem || !before) return `⚠️ No moví la cita: ${problem}.`;
  const charge = await d.store.moveByOperator(
    step.chargeId,
    operatorId,
    step.at,
    now,
  );
  if (!charge)
    return "⚠️ No moví la cita: cambió mientras tanto; revisa su estado y vuelve a intentarlo.";
  const who = `*${charge.patient.alias}*`;
  const lines = [
    `📅 Moví la cita de ${who} del ${formatWhen(before.appointmentAt)} al ${formatWhen(step.at)}.`,
    await tellPatient(d, charge),
  ];
  if (d.calendar)
    lines.push(
      await d
        .calendar(charge)
        .catch(() => "📅 No pude agendarla en tu calendario."),
      `Si tenías la cita anterior (${formatWhen(before.appointmentAt)}) en tu calendario, bórrala: no puedo quitarla por ti.`,
    );
  return lines.join("\n");
}

/** Aviso al paciente: solo mensaje libre dentro de la ventana; nunca plantilla. */
async function tellPatient(d: OperatorMoveDeps, c: Charge): Promise<string> {
  const who = `*${c.patient.alias}*`;
  if (!d.send || !d.window)
    return `⚠️ No le avisé a ${who}: los mensajes a pacientes no están activados en este consultorio. ${LATER}`;
  const check = await messageRecipient(
    { store: d.store, window: d.window, now: d.now },
    c.patient.phone,
  );
  if ("reason" in check)
    return `⚠️ No le avisé a ${who}: ${check.reason}${
      check.reason.startsWith("la ventana")
        ? " (no hay una plantilla aprobada para avisar cambios de cita)"
        : ""
    }. ${LATER}`;
  if (d.simulated) return `SIMULACIÓN: no le escribí a ${who} por WhatsApp.`;
  // Los botones del paso en que quedó (pagar o «Necesito cambiar»).
  const step = c.flow?.step;
  const buttons =
    step === "offer" || step === "paid"
      ? promptFor(step, c, "").buttons
      : undefined;
  try {
    await d.send.send(c.patient.phone, {
      text: `📅 El consultorio cambió tu cita: ahora es el *${formatWhen(c.appointmentAt)}*.`,
      ...(buttons ? { buttons } : {}),
    });
  } catch {
    return `⚠️ No le avisé a ${who}: WhatsApp no aceptó el mensaje. ${LATER}`;
  }
  return `Le avisé a ${who} por WhatsApp.`;
}
