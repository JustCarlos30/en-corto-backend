// Cita sin confirmar (D30). El equipo le ofrece a la profesional, una sola vez
// por cuenta, avisarle cuando una cita siga sin confirmar 1, 2 o 3 horas
// antes. Si lo activa, el worker, una vez por cita:
//   1. le manda al cliente UN recordatorio (plantilla de hoy → ventana de
//      24 h → nada), salvo que hoy ya haya recibido otro de esa cita o que
//      ya haya contestado después de la invitación (D35);
//   2. le avisa a ella en la app (`patient.alert` `appointment_unconfirmed`)
//      y le escribe en el chat con las opciones: recordarle, liberar el
//      espacio o dejarla así. Lo que elija pasa por un plan con aprobación.
//
// «Sin confirmar» = el cobro está `offered` en el paso `offer`: el cliente
// recibió (o tiene pendiente) la invitación y no ha tocado «Confirmar y
// apartar» ni «Necesito cambiar». Pagar, empezar a pagar, pedir cambio,
// cancelar o mover la cita lo saca de ahí.
//
// D35: nada de esto sale si la invitación le llegó hace menos de 30 min
// (`flow.offeredAt`): ni aviso a ella ni recordatorio al cliente. Se vuelve a
// revisar en los ciclos siguientes; si la cita llega antes, no se avisa.
//
// D36: tampoco sale si el cliente ya pagó o confirmó la MISMA cita con otro
// cobro (mismo teléfono, mismo instante); si la pagó, este cobro se cancela.
import type { Charge, ChatAgent, UnconfirmedNotice } from "@encorto/domain";
import { formatWhen } from "../operations/handlers/drafts.js";
import type {
  Account,
  AccountStore,
  UnconfirmedAlertHours,
} from "../ports/account-store.js";
import type { PatientMessage } from "../ports/patient-sender.js";
import { templateAllowed, templateSpent } from "./demo-budget.js";
import {
  attendanceConfirmed,
  cancelPaidSiblings,
  sameAppointmentCharges,
} from "./paid-appointment.js";
import { patientChannel } from "./patient-channel.js";
import {
  appointmentDay,
  businessDay,
  businessTime,
  PATIENT_BUTTONS,
  type PatientFlowDeps,
} from "./patient-flow.js";

const HOUR = 3_600_000;
/** D35: el aviso espera esto desde que le llegó la invitación. */
export const UNCONFIRMED_OFFER_GRACE_MS = 30 * 60_000;
/** «Sí, avísame» sin decir cuántas horas. */
export const UNCONFIRMED_DEFAULT_HOURS = 2;
export const UNCONFIRMED_HOURS: readonly UnconfirmedAlertHours[] = [0, 1, 2, 3];

export const isUnconfirmedHours = (v: unknown): v is UnconfirmedAlertHours =>
  typeof v === "number" && (UNCONFIRMED_HOURS as readonly number[]).includes(v);

/** Error de validación de `PATCH /v1/me` (422). */
export const UNCONFIRMED_HOURS_MESSAGE =
  "El aviso de citas sin confirmar es 0 (apagado), 1, 2 o 3 horas antes.";

/** La pregunta, una sola vez por cuenta, en el chat de la app. */
export const UNCONFIRMED_OFFER_TEXT =
  "¿Te gustaría que te avise cuando una cita no ha sido confirmada 2 horas antes de la hora, para liberar el espacio? Respóndeme «Sí, avísame» (o dime 1, 2 o 3 horas antes) o «No por ahora».";

const firstName = (c: Charge) => c.patient.alias.split(/\s+/)[0] ?? "";

/** «de hoy a las 17:00» o «del vie 18 dic, 01:00» (cita de madrugada). */
function whenText(c: Charge, now: Date): string {
  return appointmentDay(c.appointmentAt, now) === "today"
    ? `de hoy a las ${businessTime(c.appointmentAt)}`
    : `del ${formatWhen(c.appointmentAt)}`;
}

/**
 * ¿Hoy (día del negocio) ya le llegó al cliente otro recordatorio de ESTA
 * cita? Se lee de lo guardado en el cobro: invitación reenviada o que salió
 * tarde (`flow.reofferedAt`), avisos del cobro CoDi (`flow.codi.*`, D29) y
 * recordatorio de pago ya reclamado (`reminderAt` con `reminderState` distinto
 * de `queued`). El recordatorio del día anterior (`flow.reminded`) es solo de
 * citas pagadas, que nunca están sin confirmar.
 */
export function remindedToday(c: Charge, now: Date): boolean {
  const today = businessDay(now);
  const stamps = [
    c.flow?.reofferedAt,
    c.flow?.codi?.warnedAt,
    c.flow?.codi?.expiredAt,
    c.flow?.codi?.nudgedAt,
    c.reminderState && c.reminderState !== "queued" ? c.reminderAt : undefined,
  ];
  return stamps.some((s) => {
    const t = s ? Date.parse(s) : Number.NaN;
    return Number.isFinite(t) && businessDay(new Date(t)) === today;
  });
}

/**
 * Última vez que le llegó la invitación (`flow.offeredAt`, D35). NaN si no
 * hay registro (cobros de antes de D35: se avisa como antes).
 */
export function offerDeliveredAt(c: Charge): number {
  const at = c.flow?.offeredAt;
  return at ? Date.parse(at) : Number.NaN;
}

/** ¿La invitación le llegó hace menos de 30 min? (D35). */
export function offerIsFresh(c: Charge, now: Date): boolean {
  const at = offerDeliveredAt(c);
  return Number.isFinite(at) && now.getTime() - at < UNCONFIRMED_OFFER_GRACE_MS;
}

/** El recordatorio libre (ventana abierta); mismos botones que la plantilla. */
export function unconfirmedReminder(
  c: Charge,
  clinic: string,
  now: Date,
): PatientMessage {
  const when =
    appointmentDay(c.appointmentAt, now) === "today"
      ? `de hoy a las ${businessTime(c.appointmentAt)}`
      : `del ${formatWhen(c.appointmentAt)}`;
  return {
    text: `Hola ${firstName(c)} 👋 Tu cita en ${clinic} ${when} sigue sin confirmar. ¿Confirmas tu asistencia?`,
    buttons: [
      // Mismo payload que «Confirmar y apartar»: sigue con anticipo/total.
      { id: PATIENT_BUTTONS.pagar, title: "Sí, confirmo" },
      { id: PATIENT_BUTTONS.cambiar, title: "Necesito cambiar" },
    ],
  };
}

type ClientPlan = UnconfirmedNotice["client"];

/** Qué línea lleva el mensaje del equipo según lo que pasó con el cliente. */
function clientLine(client: ClientPlan, delivered: boolean): string {
  switch (client) {
    case "template":
    case "window":
      return delivered
        ? "Le mandé un recordatorio por WhatsApp para que confirme."
        : "Intenté mandarle un recordatorio por WhatsApp, pero no se aceptó.";
    case "already_reminded":
      return "No le escribí otra vez: hoy ya recibió un recordatorio.";
    case "no_channel":
      return "No le escribí: no te ha escrito en las últimas 24 horas y la plantilla de recordatorio aún no está aprobada.";
    case "no_consent":
      return "No le escribí: no tiene permiso para mensajes.";
    case "offer_pending":
      return "Su invitación todavía no le llega: sale en cuanto te escriba al WhatsApp del negocio.";
    case "client_replied":
      return "No le escribí otra vez: ya contestó después de su invitación, pero no confirmó.";
  }
}

/** Las opciones cuando el recordatorio ya le llegó: no se ofrece otro (D35). */
export const UNCONFIRMED_CHOICES_REMINDED =
  "¿Liberas el espacio o la dejas así? Respóndeme «libera el espacio» o «déjala así».";
/** Las opciones cuando no le llegó ningún recordatorio. */
export const UNCONFIRMED_CHOICES =
  "¿Le recuerdo, liberas el espacio o la dejas así? Respóndeme «recuérdale», «libera el espacio» o «déjala así».";

/** Lo que el equipo le escribe a ella en el chat cuando avisa (D30, D35). */
export function unconfirmedChatText(
  c: Charge,
  now: Date,
  client: ClientPlan,
  delivered: boolean,
): string {
  const reminded = delivered && (client === "template" || client === "window");
  return `⏰ ${c.patient.alias} no ha confirmado su cita ${whenText(c, now)}. ${clientLine(client, delivered)}\n${reminded ? UNCONFIRMED_CHOICES_REMINDED : UNCONFIRMED_CHOICES}`;
}

export type UnconfirmedAlertDeps = Pick<
  PatientFlowDeps,
  "store" | "send" | "clinic" | "simulated" | "now" | "window" | "templates"
> & {
  /** Cuentas: el ajuste y la oferta única. Sin cuenta (fijas): nada. */
  accounts: Pick<AccountStore, "get" | "claimUnconfirmedOffer">;
  /** Mensaje del equipo en el chat de la app (historial + `chat.message`). */
  say?: (
    operatorId: string,
    text: string,
    /** false: sin push (el `patient.alert` ya lo manda). */
    push?: false,
    /** Quién del equipo lo firma en el chat (D38). */
    agent?: ChatAgent,
  ) => Promise<void>;
  /** `patient.alert` `appointment_unconfirmed` con alias y hora. */
  notify?: (c: Charge) => Promise<void>;
};

/**
 * ¿El cliente escribió al WhatsApp del negocio después de que le llegó la
 * invitación? Se lee del último mensaje entrante de su teléfono (la ventana
 * de 24 h): sus mensajes van a su cita abierta. Sin registro: false.
 */
async function repliedAfterOffer(
  d: Pick<UnconfirmedAlertDeps, "window">,
  c: Charge,
): Promise<boolean> {
  const offered = offerDeliveredAt(c);
  if (!Number.isFinite(offered) || !d.window) return false;
  const last = await d.window.lastInbound(c.patient.phone).catch(() => null);
  return Boolean(last && last.getTime() > offered);
}

/**
 * D36: ¿el cliente ya pagó o confirmó ESTA cita (mismo teléfono, mismo
 * instante) con otro cobro? Entonces no está sin confirmar. Si otro cobro de
 * la cita está pagado, los que sobran sin pagar ni enviados (este incluido)
 * se cancelan. Si no se pudo leer, tampoco se avisa en este ciclo.
 */
async function confirmedElsewhere(
  d: Pick<UnconfirmedAlertDeps, "store">,
  c: Charge,
): Promise<boolean> {
  const others = await sameAppointmentCharges(d.store, c).catch(() => null);
  if (!others) return true;
  const paid = others.find((x) => x.status === "verified");
  if (paid) await cancelPaidSiblings(d.store, paid);
  return others.some(attendanceConfirmed);
}

/** Por dónde (o por qué no) le escribimos al cliente. */
async function planClient(
  d: UnconfirmedAlertDeps,
  c: Charge,
  now: Date,
): Promise<{ client: ClientPlan; template: boolean }> {
  const patient = (await d.store.patients(c.patient.phone))[0];
  if (!patient?.consent) return { client: "no_consent", template: false };
  // La invitación aún no le llega: esa es su única cita pendiente de
  // recibir; no se le manda un «sigue sin confirmar» de algo que no vio.
  if (c.flow?.offerPending) return { client: "offer_pending", template: false };
  if (remindedToday(c, now))
    return { client: "already_reminded", template: false };
  // Ya escribió (texto o botón) después de recibir la invitación (D35): no
  // se le encima un «sigue sin confirmar»; ella decide.
  if (await repliedAfterOffer(d, c))
    return { client: "client_replied", template: false };
  // La plantilla dice «de hoy a las»: solo para citas de hoy (D25).
  // D41: en el tope de la demo no sale la plantilla (la ventana sí).
  const template =
    appointmentDay(c.appointmentAt, now) === "today" &&
    d.send.hasTemplate("recordatorioHoy") &&
    (await templateAllowed(d.templates, c.operatorId));
  const channel = await patientChannel(d, c.patient.phone, template);
  if (channel.kind === "none") return { client: "no_channel", template };
  return { client: channel.kind, template };
}

/**
 * Worker (D30), cada ciclo de mantenimiento: ofrece el aviso (una vez por
 * cuenta, el primer ciclo en que tiene una cita sin confirmar en las próximas
 * 24 h) y, con el aviso activo, avisa de cada cita sin confirmar al llegar
 * su hora (`appointmentAt − horas`), una sola vez por cita: el reclamo
 * (`claimUnconfirmed`) va antes de mandar nada, así un reinicio no repite.
 */
export async function deliverUnconfirmedAlerts(
  d: UnconfirmedAlertDeps,
): Promise<{ offers: number; alerts: number; reminders: number }> {
  const done = { offers: 0, alerts: 0, reminders: 0 };
  if (!d.store.unconfirmedDue || !d.store.claimUnconfirmed) return done;
  const now = d.now();
  const t = now.getTime();
  const accounts = new Map<string, Account | null>();
  const accountOf = async (id: string) => {
    if (!accounts.has(id))
      accounts.set(id, await d.accounts.get(id).catch(() => null));
    return accounts.get(id) ?? null;
  };
  const offered = new Set<string>();
  for (const c of await d.store.unconfirmedDue(now)) {
    const at = Date.parse(c.appointmentAt);
    if (
      c.status !== "offered" ||
      c.flow?.step !== "offer" ||
      c.attendance === "cancelled" ||
      !(at > t) ||
      at - t > 24 * HOUR
    )
      continue;
    const account = await accountOf(c.operatorId);
    if (account?.status !== "activa") continue;
    const hours = account.settings?.unconfirmedAlertHours;
    if (hours === undefined) {
      // Aún no decide: se le pregunta una sola vez (reclamo en la cuenta).
      if (
        !account.settings?.unconfirmedOfferAt &&
        d.say &&
        d.accounts.claimUnconfirmedOffer &&
        !offered.has(c.operatorId)
      ) {
        offered.add(c.operatorId);
        if (
          await d.accounts
            .claimUnconfirmedOffer(c.operatorId, now)
            .catch(() => false)
        ) {
          await d.say(c.operatorId, UNCONFIRMED_OFFER_TEXT).catch(() => {});
          done.offers++;
        }
      }
      continue;
    }
    if (hours === 0 || t < at - hours * HOUR) continue;
    if (c.flow.unconfirmed?.appointmentAt === c.appointmentAt) continue;
    // D35: invitación recién entregada: todavía no (sin reclamo; se revisa
    // en el siguiente ciclo, y si la cita llega antes no se avisa).
    if (offerIsFresh(c, now)) continue;
    // D36: pagar (o confirmar) la misma cita con otro cobro ya la confirmó.
    if (await confirmedElsewhere(d, c)) continue;
    const plan = await planClient(d, c, now);
    const sending = plan.client === "template" || plan.client === "window";
    const stamp = now.toISOString();
    const notice: UnconfirmedNotice = {
      appointmentAt: c.appointmentAt,
      alertedAt: stamp,
      client: plan.client,
      ...(sending ? { remindedAt: stamp } : {}),
    };
    if (!(await d.store.claimUnconfirmed(c.id, notice, now))) continue;
    done.alerts++;
    // Reclamado: sale una sola vez, aunque WhatsApp no lo acepte.
    let delivered = false;
    if (sending) {
      try {
        if (d.simulated) delivered = true;
        else if (plan.client === "template" && plan.template) {
          delivered = await d.send.sendTemplate(
            c.patient.phone,
            "recordatorioHoy",
            [firstName(c), await d.clinic(c), businessTime(c.appointmentAt)],
            [PATIENT_BUTTONS.pagar, PATIENT_BUTTONS.cambiar],
          );
          if (delivered) await templateSpent(d.templates, c.operatorId);
        } else {
          await d.send.send(
            c.patient.phone,
            unconfirmedReminder(c, await d.clinic(c), now),
          );
          delivered = true;
        }
      } catch {
        delivered = false;
      }
      if (delivered) done.reminders++;
    }
    await d.notify?.(c).catch(() => {});
    await d
      .say?.(
        c.operatorId,
        unconfirmedChatText(c, now, plan.client, delivered),
        d.notify ? false : undefined,
        "recordatorio",
      )
      .catch(() => {});
  }
  return done;
}

const plain = (v: string) =>
  v
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[¡!¿?.,;:«»"()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Horas de un `Recuerda Citas sin confirmar | …` aprobado (D30), o null si el
 * paso no es de este aviso. «no avisar» → 0; «avisar 3 h antes» → 3; sin
 * número → 2. Fuera de 1–3 → null (el paso solo queda en memoria).
 */
export function unconfirmedHabit(
  subject: string,
  fact: string,
): UnconfirmedAlertHours | null {
  const text = plain(`${subject} ${fact}`);
  if (!/\bsin confirmar\b/.test(text)) return null;
  if (/\bno (me )?avis|\bya no\b|\bapagad|\bdesactiv/.test(text)) return 0;
  const hours = readHours(text);
  if (hours === null) return UNCONFIRMED_DEFAULT_HOURS;
  return hours >= 1 && hours <= 3 ? (hours as UnconfirmedAlertHours) : null;
}

const WORD_HOURS: Record<string, number> = {
  una: 1,
  un: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
};

/** «2 horas», «2 h», «dos horas», «una hora», «media hora» (= 0.5). */
export function readHours(text: string): number | null {
  if (/\bmedia hora\b/.test(text)) return 0.5;
  const digits = /\b(\d{1,2})\s*(?:h|hr|hrs|hora|horas)\b/.exec(text);
  if (digits) return Number(digits[1]);
  const words = /\b(una|un|dos|tres|cuatro|cinco|seis)\s+(?:hora|horas)\b/.exec(
    text,
  );
  return words ? (WORD_HOURS[words[1] ?? ""] ?? null) : null;
}

/** Hecho de memoria que guarda el ajuste (`Recuerda Citas sin confirmar | …`). */
export const unconfirmedFact = (hours: UnconfirmedAlertHours) =>
  hours === 0
    ? "no avisarme de citas sin confirmar"
    : `avisarme ${hours} h antes si una cita sigue sin confirmar`;

/**
 * Deja el ajuste en la cuenta cuando ella aprobó el `Recuerda` (D30). Lo
 * llama el worker; el api lo cambia por `PATCH /v1/me`. "" si la cuenta no
 * guarda ajustes (cuentas fijas: queda solo en memoria).
 */
export async function saveUnconfirmedHabit(
  accounts: Pick<AccountStore, "setUnconfirmedAlert">,
  operatorId: string,
  hours: UnconfirmedAlertHours,
  now: Date,
): Promise<string> {
  if (!accounts.setUnconfirmedAlert) return "";
  const saved = await accounts
    .setUnconfirmedAlert(operatorId, hours, now)
    .catch(() => false);
  if (!saved) return "";
  return hours === 0
    ? "Ya no te aviso de citas sin confirmar."
    : `Desde ahora te aviso cuando una cita siga sin confirmar ${hours} h antes.`;
}
