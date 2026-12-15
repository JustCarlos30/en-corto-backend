// Composición del worker para planes aprobados desde la app (API v1): avisa
// por el outbox qué cobros cambió la ejecución, para SSE y push.
import {
  chargeNewDraftId,
  type EventOutbox,
  type PaymentStore,
  type PlanStep,
} from "@encorto/application";

/**
 * `chargeUpdated` para `PaymentPorts`: tras ejecutar los pasos aprobados desde
 * la app, publica `charge.updated` con el estado actual de cada cobro que
 * tocaron (aprobar, mover, cancelar, asistencia, recordatorio). Solo IDs y estado.
 */
export function chargeUpdatedPublisher(o: {
  businessId: string;
  store: Pick<PaymentStore, "get">;
  events: EventOutbox;
  now?: () => Date;
}) {
  return async (steps: readonly PlanStep[], taskId?: string) => {
    const ids = new Set<string>();
    for (const step of steps) {
      if (
        step.kind === "charge" ||
        step.kind === "move" ||
        step.kind === "cancel"
      )
        ids.add(step.chargeId);
      else if (step.kind === "chargeNew" && taskId)
        // El borrador lo creó el worker al ejecutar (planes de la app).
        ids.add(chargeNewDraftId(taskId, step.n));
      else if (step.kind === "attendance" || step.kind === "remind")
        ids.add(step.id);
    }
    for (const id of ids) {
      const charge = await o.store.get(id);
      if (!charge) continue;
      await o.events.publish(
        {
          businessId: o.businessId,
          type: "charge.updated",
          data: { chargeId: id, status: charge.status },
        },
        o.now?.() ?? new Date(),
      );
    }
  };
}
