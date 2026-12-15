// Aprobación, cancelación, reconciliación y estado de cobros existentes.
import { type Charge, formatPesos } from "@encorto/domain";
import type { CreationResult } from "../../ports/payment-gateway.js";
import { unreachableText } from "../../use-cases/patient-channel.js";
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
    const who = existing ? `*${existing.patient.alias}*` : "ese cobro";
    if (!patient?.consent) {
      lines.push(
        `⚠️ ${who} no tiene permiso para cobros. Dale de alta con permiso y vuelve a pedirlo.`,
      );
      continue;
    }
    if (d.offer) {
      lines.push(await offerCharge(id, who, d, d.offer));
      continue;
    }
    const charge = await store.approve(id, d.task.operatorId, d.now());
    if (!charge) {
      lines.push(
        `⚠️ El cobro de ${who} ya no está disponible (ya se procesó o venció la propuesta).`,
      );
      continue;
    }
    if (!(await d.allowed())) {
      await store.creationResult(id, { status: "rejected" }, d.now());
      lines.push("⚠️ Tu sesión venció antes de enviar; no se cobró nada.");
      break;
    }
    let result: CreationResult;
    try {
      result = await d.gateway.create(charge);
    } catch {
      result = { status: "unknown" };
    }
    await store.creationResult(id, result, d.now());
    const amount = `*$${formatPesos(charge.amountMinor)}*`;
    lines.push(
      result.status === "accepted"
        ? `📲 Le mandé a ${who} la solicitud de ${amount} por CoDi. Te aviso cuando caiga.`
        : result.status === "rejected"
          ? `⚠️ pey rechazó el cobro de ${amount} a ${who}${result.reason ? ` (${result.reason})` : ""}. No se cobró nada.`
          : `⚠️ No sé si el cobro de ${amount} a ${who} llegó a pey. No lo repitas; revísalo con Estado.`,
    );
  }
  return `${d.simulated ? "SIMULACIÓN. " : ""}${lines.join("\n")}`;
}

/** Aprobar con flujo de cita: el paciente elige monto y forma de pago. */
async function offerCharge(
  id: string,
  who: string,
  d: OperationContext,
  offer: (charge: Charge) => Promise<boolean | { reason: string }>,
): Promise<string> {
  const charge = await d.store.offer(id, d.task.operatorId, d.now());
  if (!charge)
    return `⚠️ El cobro de ${who} ya no está disponible (ya se procesó o venció la propuesta).`;
  const amount = charge.depositMinor
    ? `anticipo *$${formatPesos(charge.depositMinor)}* o total *$${formatPesos(charge.totalMinor ?? charge.amountMinor)}*`
    : `*$${formatPesos(charge.amountMinor)}*`;
  const sent = await offer(charge);
  // Sin plantilla y fuera de la ventana de 24 h: no se intentó y se dice por
  // qué. La cita queda ofrecida: si el paciente escribe, el flujo le contesta
  // con la misma invitación.
  if (typeof sent === "object")
    return `⚠️ ${unreachableText(charge.patient.alias, sent.reason)}`;
  return sent
    ? `📨 Le mandé a ${who} su cita para apartarla (${amount}). Elige cómo pagar por CoDi; te aviso cuando caiga.`
    : `⚠️ No pude mandarle el mensaje a ${who}: WhatsApp no lo aceptó. Pídele que te mande un mensaje al WhatsApp del negocio y vuelve a intentarlo.`;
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
