// Aprobación, cancelación, reconciliación y estado de cobros existentes.
import { type Charge, formatPesos } from "@encorto/domain";
import type { CreationResult } from "../../ports/payment-gateway.js";
import type { PaymentStore } from "../../ports/payment-store.js";
import { cancelBlocked, cancelledText } from "../../use-cases/app-charges.js";
import { pendingOfferText } from "../../use-cases/patient-channel.js";
import type { OperationContext } from "../context.js";
import type { OperationOf } from "../operation.js";
import { formatWhen } from "./drafts.js";
import { statusLabel } from "./schedule.js";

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
    // Reintento de la misma cita: no se crea un segundo cobro (D24).
    const twin =
      existing?.status === "draft"
        ? await liveTwin(d.store, existing)
        : undefined;
    if (existing && twin) {
      await d.store.cancel(existing.id, existing.operatorId);
      lines.push(await sameAppointment(twin, d));
      continue;
    }
    const payable = await canCharge(d);
    if (d.offer) {
      lines.push(await offerCharge(id, who, d, d.offer, payable));
      continue;
    }
    // Sin flujo de cita no hay forma de pedir solo asistencia: el borrador se
    // queda como está y no se llama a pey.
    if (!payable) {
      lines.push(`⚠️ ${CLABE_PENDING} No le mandé el cobro a ${who}.`);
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
          : `📲 Le mandé a ${who} la solicitud de ${amount} por CoDi, pero el banco aún no la confirma. Si paga te aviso; si no, vence sola en 10 min. No la repitas.`,
    );
  }
  return `${d.simulated ? "SIMULACIÓN. " : ""}${lines.join("\n")}`;
}

/** Lo que lee la operadora cuando su CLABE aún no puede recibir cobros. */
export const CLABE_PENDING =
  "Tu CLABE aún no está activa en pey (tarda hasta 5 días hábiles), así que todavía no puedo cobrar.";

/** Ante una falla al leer la cuenta, mejor no cobrar que cobrar a otra. */
async function canCharge(d: OperationContext): Promise<boolean> {
  if (!d.canCharge) return true;
  try {
    return await d.canCharge(d.task.operatorId);
  } catch {
    return false;
  }
}

/**
 * Aprobar con flujo de cita: el paciente elige monto y forma de pago. Sin
 * CLABE activa (BANK_ROUTING=required) solo se le pide confirmar asistencia.
 */
async function offerCharge(
  id: string,
  who: string,
  d: OperationContext,
  offer: (charge: Charge) => Promise<boolean | { reason: string }>,
  payable: boolean,
): Promise<string> {
  const charge = await d.store.offer(
    id,
    d.task.operatorId,
    d.now(),
    payable ? undefined : { attendanceOnly: true },
  );
  if (!charge)
    return `⚠️ El cobro de ${who} ya no está disponible (ya se procesó o venció la propuesta).`;
  const amount = charge.depositMinor
    ? `anticipo *$${formatPesos(charge.depositMinor)}* o total *$${formatPesos(charge.totalMinor ?? charge.amountMinor)}*`
    : `*$${formatPesos(charge.amountMinor)}*`;
  const sent = await offer(charge);
  // Le llegó: el aviso de cita sin confirmar espera 30 min desde aquí (D35).
  if (sent === true) await markOffered(d.store, charge.id, d.now());
  // Sin plantilla y fuera de la ventana de 24 h: no se intentó y se dice por
  // qué. La invitación queda pendiente en el cobro y el worker la manda en
  // cuanto el cliente escriba (D24).
  if (typeof sent === "object") {
    await d.store.markOfferPending(charge.id, true, d.now());
    return `⚠️ ${pendingOfferText(charge.patient.alias, sent.reason)}${charge.flow?.attendanceOnly ? `\n⚠️ ${CLABE_PENDING} Solo le pediré confirmar asistencia, sin cobro.` : ""}`;
  }
  if (charge.flow?.attendanceOnly)
    return sent
      ? `📨 Le pedí a ${who} que confirme su cita; te aviso cuando responda.\n⚠️ ${CLABE_PENDING} Esta vez solo confirmo asistencia, sin cobro.`
      : `⚠️ No pude mandarle el mensaje a ${who}: WhatsApp no lo aceptó. Pídele que te mande un mensaje al WhatsApp del negocio y vuelve a intentarlo.`;
  return sent
    ? `📨 Le mandé a ${who} su cita para apartarla (${amount}). Elige cómo pagar por CoDi; te aviso cuando caiga.`
    : `⚠️ No pude mandarle el mensaje a ${who}: WhatsApp no lo aceptó. Pídele que te mande un mensaje al WhatsApp del negocio y vuelve a intentarlo.`;
}

/**
 * Cobros que cuentan como «ya cobrada esa cita»: la invitación o el cobro
 * siguen vivos y sin pagar. `rejected`, `expired` y `cancelled` no: ahí sí
 * se puede mandar uno nuevo.
 */
const LIVE_UNPAID = new Set(["offered", "sending", "pending", "unknown"]);

/**
 * Otro cobro vivo sin pagar del mismo cliente para la misma cita (mismo
 * instante, aunque la zona venga escrita distinto). Lo usan la preparación
 * del plan y la ejecución: un reintento nunca crea un segundo cobro (D24).
 */
export async function liveTwin(
  store: Pick<PaymentStore, "list">,
  charge: Pick<Charge, "id" | "patient" | "appointmentAt">,
): Promise<Charge | undefined> {
  const at = Date.parse(charge.appointmentAt);
  if (!Number.isFinite(at)) return undefined;
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const rows = await store.list({
    phone: charge.patient.phone,
    from: day(at - 86_400_000),
    to: day(at + 86_400_000),
    limit: 50,
  });
  return rows
    .filter(
      (c) =>
        c.id !== charge.id &&
        LIVE_UNPAID.has(c.status) &&
        Date.parse(c.appointmentAt) === at,
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
}

/** Ya había cobro para esa cita: se reofrece o se dice en qué va. */
export async function sameAppointment(
  twin: Charge,
  d: OperationContext,
): Promise<string> {
  const head = `*${twin.patient.alias}* ya tiene un cobro para su cita del ${formatWhen(twin.appointmentAt)}; no creé otro.`;
  if (twin.status === "offered") {
    const again = await reofferCharge(twin, d);
    // Si la invitación no salió, el paso se ve como aviso (⚠️ al inicio).
    return again.startsWith("⚠️ ")
      ? `⚠️ ${head} ${again.slice(3)}`
      : `${head} ${again}`;
  }
  return `${head} Va en «${statusLabel(twin.status)}».`;
}

/**
 * Reenvía la invitación de un cobro `offered` cuyo cliente aún no la contesta
 * (`Recordar` y reintentos, D24). Mismo canal que al aprobar: plantilla →
 * ventana de 24 h → queda pendiente y sale en cuanto el cliente escriba.
 */
export async function reofferCharge(
  charge: Charge,
  d: OperationContext,
): Promise<string> {
  const who = `*${charge.patient.alias}*`;
  if (charge.flow?.step !== "offer")
    return `${who} ya recibió su invitación y está eligiendo cómo pagar; no se la reenvío.`;
  if (Date.parse(charge.appointmentAt) <= d.now().getTime())
    return `⚠️ No le reenvié la invitación a ${who}: la cita ya pasó.`;
  const patient = (await d.store.patients(charge.patient.phone))[0];
  if (!patient?.consent)
    return `⚠️ ${who} no tiene permiso para mensajes y cobros. Dale de alta con permiso y vuelve a pedirlo.`;
  if (!d.offer)
    return `⚠️ No le reenvié la invitación a ${who}: los mensajes a clientes no están activados en tu negocio.`;
  const sent = await d.offer(charge);
  if (typeof sent === "object") {
    await d.store.markOfferPending(charge.id, true, d.now());
    return `⚠️ ${pendingOfferText(charge.patient.alias, sent.reason)}`;
  }
  if (!sent)
    return `⚠️ No pude mandarle el mensaje a ${who}: WhatsApp no lo aceptó. Pídele que te mande un mensaje al WhatsApp del negocio y vuelve a intentarlo.`;
  await d.store.markOfferPending(charge.id, false, d.now());
  // Cuenta para la regla de un solo recordatorio al día (D30).
  await markReoffered(d.store, charge.id, d.now());
  await markOffered(d.store, charge.id, d.now());
  return `📨 Le reenvié a ${who} la invitación de su cita del ${formatWhen(charge.appointmentAt)}. Te aviso cuando pague.`;
}

/** `flow.reofferedAt` (D30), mejor esfuerzo: un store sin él no falla. */
export async function markReoffered(
  store: Pick<PaymentStore, "markReoffered">,
  id: string,
  now: Date,
): Promise<void> {
  try {
    await store.markReoffered?.(id, now);
  } catch {
    // Solo afina la regla de un recordatorio; la invitación ya salió.
  }
}

/** `flow.offeredAt` (D35), mejor esfuerzo: un store sin él no falla. */
export async function markOffered(
  store: Pick<PaymentStore, "markOffered">,
  id: string,
  now: Date,
): Promise<void> {
  try {
    await store.markOffered?.(id, now);
  } catch {
    // Solo afina cuándo avisar de la cita sin confirmar; ya salió.
  }
}

/**
 * Cancela cobros sin pagar (`CANCELLABLE_STATUSES`, D24): el paso «Cancelar»
 * de un plan aprobado. Cierra el flujo del cliente; un pago verificado nunca.
 */
export async function cancelCharges(
  op: ByIds,
  { store, task }: OperationContext,
): Promise<string> {
  const lines: string[] = [];
  for (const id of op.ids) {
    const charge = await store.get(id);
    if (!charge) {
      lines.push("⚠️ No encontré ese cobro.");
      continue;
    }
    const blocked = cancelBlocked(charge, task.operatorId);
    if (blocked) {
      lines.push(`⚠️ *${charge.patient.alias}*: ${blocked}`);
      continue;
    }
    const before = { status: charge.status, patient: charge.patient };
    lines.push(
      (await store.cancel(id, task.operatorId))
        ? cancelledText(before)
        : `⚠️ No cancelé el cobro de *${charge.patient.alias}*: cambió mientras tanto. Revisa su estado.`,
    );
  }
  return lines.join("\n");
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
