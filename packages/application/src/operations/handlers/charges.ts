// Aprobación, cancelación, reconciliación y estado de cobros existentes.
import type { PaymentGateway } from "../../ports/payment-gateway.js";
import type { OperationContext } from "../context.js";
import type { OperationOf } from "../operation.js";

// Las cuatro operaciones comparten la misma forma: una lista de IDs.
type ByIds = OperationOf<"approve" | "cancel" | "status" | "recheck">;

export async function approveCharges(
  op: ByIds,
  d: OperationContext,
): Promise<string> {
  const { store } = d;
  const lines = [];
  for (const id of op.ids) {
    if (!(await d.allowed())) break;
    const existing = await store.get(id);
    const patient =
      existing && (await store.patients(existing.patient.phone))[0];
    if (!patient?.consent) {
      lines.push(`${id}: consentimiento ausente.`);
      continue;
    }
    const charge = await store.approve(id, d.task.operatorId, d.now());
    if (!charge) {
      lines.push(`${id}: no disponible, ya procesado o propuesta vencida.`);
      continue;
    }
    if (!(await d.allowed())) {
      await store.creationResult(id, { status: "rejected" }, d.now());
      lines.push(`${id}: autorización vencida antes de enviar.`);
      break;
    }
    let result: Awaited<ReturnType<PaymentGateway["create"]>>;
    try {
      result = await d.gateway.create(charge);
    } catch {
      result = { status: "unknown" };
    }
    await store.creationResult(id, result, d.now());
    lines.push(
      `${id}: ${result.status === "accepted" ? "push aceptado; pago pendiente" : result.status === "rejected" ? "rechazado por proveedor" : "resultado incierto; NO repetir el cobro, revisar con proveedor"}.`,
    );
  }
  return `${d.simulated ? "SIMULACIÓN. " : ""}${lines.join("\n")}`;
}

export async function cancelCharges(
  op: ByIds,
  { store, task }: OperationContext,
): Promise<string> {
  return (
    await Promise.all(
      op.ids.map(
        async (id) =>
          `${id}: ${(await store.cancel(id, task.operatorId)) ? "propuesta cancelada" : "no cancelado; un push enviado no se revoca aquí"}.`,
      ),
    )
  ).join("\n");
}

export async function recheckCharges(
  op: ByIds,
  d: OperationContext,
): Promise<string> {
  for (const id of op.ids) {
    if (await d.allowed()) await d.store.recheck(id, d.now());
  }
  return "Solicité conciliar nuevamente los eventos firmados disponibles. No se creó ni repitió ningún cobro. Consulta Estado ID.";
}

export async function chargeStatus(
  op: ByIds,
  { store }: OperationContext,
): Promise<string> {
  return (
    await Promise.all(
      op.ids.map(async (id) => {
        const charge = await store.get(id);
        return charge
          ? `${id}: ${charge.status}; aviso ${charge.notification ?? "sin emitir"}; CEP ${charge.evidence ? "adjunto (evidencia adicional)" : "sin adjuntar"}.`
          : `${id}: no encontrado.`;
      }),
    )
  ).join("\n");
}
