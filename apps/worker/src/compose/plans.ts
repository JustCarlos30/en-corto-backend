// Composición del worker para planes aprobados desde la app (API v1): avisa
// por el outbox qué cobros cambió la ejecución, para SSE y push.
import type { EventOutbox, PaymentStore, PlanStep } from "@encorto/application";

/**
 * `chargeUpdated` para `PaymentPorts`: tras ejecutar los pasos aprobados desde
 * la app, publica `charge.updated` con el estado actual de cada cobro que
 * tocaron (aprobar, mover, asistencia, recordatorio). Solo IDs y estado.
 */
export function chargeUpdatedPublisher(o: {
  businessId: string;
  store: Pick<PaymentStore, "get">;
  events: EventOutbox;
  now?: () => Date;
}) {
  return async (steps: readonly PlanStep[]) => {
    const ids = new Set<string>();
    for (const step of steps) {
      if (step.kind === "charge" || step.kind === "move")
        ids.add(step.chargeId);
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
