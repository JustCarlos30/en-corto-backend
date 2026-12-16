// D32: un plan que corrige al anterior («Es para las 8 p.m.», «Hoy a las 9»)
// no deja vivo el cobro que creó el plan corregido para el mismo paciente.
import type { Charge } from "@encorto/domain";
import { formatWhen } from "../operations/handlers/drafts.js";
import {
  type AssistantStore,
  CONVERSATION_MS,
  type PlanRecord,
} from "../ports/assistant-store.js";
import type { PaymentStore } from "../ports/payment-store.js";
import { cancelBlocked } from "./app-charges.js";

/** Planes recientes que se revisan al buscar la cadena de correcciones. */
const RECENT_PLANS = 50;

/**
 * Planes que `planId` reemplazó, directa o indirectamente (A ← B ← C), en la
 * misma conversación: cada eslabón se reemplazó con la hora exacta del plan
 * siguiente (`supersededAt == createdAt`, como lo guarda `savePlan`), es de
 * la operadora (no un «Mover cita» de paciente) y se creó a lo más
 * `CONVERSATION_MS` antes. Un plan viejo que solo quedó reemplazado por uno
 * nuevo horas después no cuenta como corregido.
 */
export async function replacedPlanChain(
  assistant: Pick<AssistantStore, "getPlan" | "listPlans">,
  operatorId: string,
  planId: string,
  now: Date,
): Promise<PlanRecord[]> {
  const plan = await assistant.getPlan(planId);
  if (!plan || plan.operatorId !== operatorId || plan.source === "patient")
    return [];
  const recent = await assistant.listPlans(
    operatorId,
    { limit: RECENT_PLANS },
    now,
  );
  const chain: PlanRecord[] = [];
  const seen = new Set([plan.id]);
  let frontier = [plan];
  while (frontier.length > 0) {
    const next: PlanRecord[] = [];
    for (const p of frontier) {
      const at = Date.parse(p.createdAt);
      for (const r of recent) {
        if (
          seen.has(r.id) ||
          r.source === "patient" ||
          !r.supersededAt ||
          Date.parse(r.supersededAt) !== at ||
          at - Date.parse(r.createdAt) > CONVERSATION_MS
        )
          continue;
        seen.add(r.id);
        next.push(r);
      }
    }
    chain.push(...next);
    frontier = next;
  }
  return chain;
}

/**
 * Cobro que el plan corregido dejó vivo y que se puede retirar sin tocar
 * dinero: borrador o invitación (`draft`/`offered`) sin solicitud CoDi en pey.
 */
export const retirableCharge = (c: Charge) =>
  (c.status === "draft" || c.status === "offered") &&
  !c.transactionId &&
  !c.codiId;

/**
 * Tras crear o aprobar el cobro `kept` en el plan `planId`: cancela los
 * cobros que crearon los planes que este corrigió (`replacedPlanChain`) para
 * el mismo paciente, si siguen sin pagar y sin CoDi. Usa el mismo
 * `store.cancel` del paso «Cancelar» (cierra el flujo y quita la invitación
 * pendiente). Devuelve una línea corta por cobro cancelado. Nunca lanza: si
 * algo falla, el cobro nuevo ya quedó y no se cancela nada.
 */
export async function cancelReplacedCharges(d: {
  assistant: Pick<AssistantStore, "getPlan" | "listPlans">;
  store: Pick<PaymentStore, "get" | "cancel">;
  operatorId: string;
  planId: string;
  kept: Pick<Charge, "id" | "patient">;
  now: Date;
}): Promise<string[]> {
  try {
    const chain = await replacedPlanChain(
      d.assistant,
      d.operatorId,
      d.planId,
      d.now,
    );
    const ids = new Set(
      chain.flatMap((p) =>
        p.results.flatMap((r) => (r.chargeId ? [r.chargeId] : [])),
      ),
    );
    ids.delete(d.kept.id);
    const lines: string[] = [];
    for (const id of ids) {
      const old = await d.store.get(id);
      if (
        !old ||
        old.patient.phone !== d.kept.patient.phone ||
        !retirableCharge(old) ||
        cancelBlocked(old, d.operatorId)
      )
        continue;
      if (await d.store.cancel(id, d.operatorId))
        lines.push(
          `Cancelé la cita anterior de ${old.patient.alias} (${formatWhen(old.appointmentAt)}).`,
        );
    }
    return lines;
  } catch {
    return [];
  }
}
