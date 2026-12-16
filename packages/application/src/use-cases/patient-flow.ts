// Flujo del paciente por WhatsApp: apartar la cita, elegir monto y forma de
// pago CoDi, recibir el comprobante, confirmar asistencia o reagendar.
// El paciente solo elige entre opciones que fijó la operadora (monto total o
// anticipo, horarios libres); mover una cita siempre lo aprueba ella (plan
// «Mover cita» en la app). Lo que la operadora debe saber sale como
// `patient.alert` (app: SSE y push); por WhatsApp no se le escribe.
//
// Lo que sale por iniciativa del consultorio (invitación, recordatorio,
// comprobante, avisos de cambio) pasa por `patientChannel`: plantilla aprobada
// si la hay; si no, mensaje libre dentro de la ventana de 24 h; si tampoco,
// no se manda y la operadora lo sabe. Las respuestas a un mensaje del paciente
// (`handlePatientMessage`, incluido el QR) van dentro de la ventana por
// construcción: él acaba de escribir.
import {
  type Charge,
  type FlowStep,
  formatPesos,
  type PatientAlertKind,
} from "@encorto/domain";
import { markOffered, markReoffered } from "../operations/handlers/charges.js";
import { formatWhen } from "../operations/handlers/drafts.js";
import type { AssistantStore } from "../ports/assistant-store.js";
import type {
  PatientInboxMessage,
  PatientInput,
  PatientMessage,
  PatientSender,
} from "../ports/patient-sender.js";
import type { PatientWindow } from "../ports/patient-window.js";
import type { PaymentGateway } from "../ports/payment-gateway.js";
import type { FlowChange, PaymentStore } from "../ports/payment-store.js";
import {
  DEMO_LIMIT_REASON,
  type TemplateBudget,
  templateAllowed,
  templateSpent,
} from "./demo-budget.js";
import { paidInReminderWindow } from "./paid-appointment.js";
import {
  type PatientPurpose,
  patientChannel,
  WINDOW_CLOSED_TODAY_ONLY_REASON,
} from "./patient-channel.js";
import { markReadAndTyping } from "./patient-read.js";

/** IDs de los botones del paciente; la API solo enruta estos. */
export const PATIENT_BUTTONS = {
  pagar: "pac_pagar",
  cambiar: "pac_cambiar",
  anticipo: "pac_anticipo",
  total: "pac_total",
  codiSi: "pac_codi_si",
  codiAyuda: "pac_codi_ayuda",
  codiListo: "pac_codi_listo",
  push: "pac_push",
  qr: "pac_qr",
  telSi: "pac_tel_si",
  telOtro: "pac_tel_otro",
  vengo: "pac_vengo",
  // D29: el cobro CoDi venció sin pagarse.
  otroCodigo: "pac_otro_codigo",
  despues: "pac_pagar_despues",
} as const;
const B = PATIENT_BUTTONS;
const SLOT_BUTTON = /^pac_slot_([0-2])$/;
export const PATIENT_BUTTON_ID = /^pac_[a-z0-9_]{1,24}$/;

/** Cuántos minutos dura una cita al buscar horarios libres. */
const SLOT_MINUTES = 60;

const money = (minor: number) => `$${formatPesos(minor)}`;
const total = (c: Charge) => c.totalMinor ?? c.amountMinor;
const firstName = (c: Charge) => c.patient.alias.split(/\s+/)[0] ?? "";
/** 5512345678 → 55 •••• 5678 */
const maskPhone = (phone: string) =>
  phone.replace(/^(\d{2})\d{4}(\d{4})$/, "$1 •••• $2");

/**
 * D29: avisos de la solicitud CoDi en curso (vence a los 10 min en pey). El
 * de «por vencer» sale ≈3 min antes; el de «venció», al primer ciclo después
 * de vencer (1 min de gracia, como `expiring`); el único recordatorio, 15 min
 * después del de «venció». Luego, nada más.
 */
export const CODI_WARN_BEFORE_MS = 3 * 60_000;
export const CODI_EXPIRED_GRACE_MS = 60_000;
export const CODI_NUDGE_AFTER_MS = 15 * 60_000;
/** Solicitudes CoDi nuevas que puede pedir el cliente en un mismo cobro. */
export const MAX_CODI_RETRIES = 2;
/** Después de esto ya no se avisa (la ventana y el contexto ya no sirven). */
const CODI_NOTICE_HORIZON_MS = 2 * 3_600_000;

/** ¿El cobro venció, ya se le avisó y sigue esperando su respuesta? */
const awaitingCodiChoice = (c: Charge) =>
  c.flow?.step === "waiting" &&
  Boolean(c.flow.codi?.expiredAt) &&
  !c.flow.codi?.later &&
  (c.status === "pending" || c.status === "expired");

/**
 * Push sin `transactionId` y ya vencido: pey no contestó claro al crearlo y
 * `expireUncertain` lo venció con margen sin webhook de pago (D31). Esa
 * solicitud ya no se puede pagar.
 */
const lapsedUncertain = (c: Charge) =>
  c.payMethod !== "qr" && !c.transactionId && c.status === "expired";

/**
 * Otro código solo si pey puede decir si el anterior se pagó (push: hay
 * `transactionId`; un QR no se puede consultar antes de pagarse) o si ya no
 * se puede pagar (D31), y sin pasar del tope.
 */
const canRetryCodi = (c: Charge) =>
  (Boolean(c.transactionId) || lapsedUncertain(c)) &&
  (c.flow?.codi?.retries ?? 0) < MAX_CODI_RETRIES;

/** «Tu código vence en unos minutos. ¿Sigues ahí?» (una vez por solicitud). */
export function codiWarning(c: Charge): PatientMessage {
  return {
    text:
      c.payMethod === "qr"
        ? "Tu código QR vence en unos minutos. ¿Sigues ahí? Ábrelo desde tu app del banco → CoDi → leer QR."
        : "Tu cobro CoDi vence en unos minutos. ¿Sigues ahí? Ábrelo en tu banco y toca *Pagar*.",
  };
}

/** «Tu código venció sin pagarse. ¿Qué prefieres?» con sus botones (D29). */
export function codiExpiredPrompt(c: Charge, nudge = false): PatientMessage {
  const what = c.payMethod === "qr" ? "Tu código QR" : "Tu cobro CoDi";
  return {
    text: `${nudge ? "¿Seguimos con tu pago? " : ""}${what} venció sin pagarse. ¿Qué prefieres?`,
    buttons: [
      ...(canRetryCodi(c)
        ? [{ id: B.otroCodigo, title: "Mandar otro código" }]
        : []),
      { id: B.despues, title: "Pagar después" },
      { id: B.cambiar, title: "Cambiar la cita" },
    ],
  };
}

/** Cómo se lee el pago en el primer mensaje. */
const amountText = (c: Charge) =>
  c.depositMinor
    ? `un anticipo de ${money(c.depositMinor)} o el total de ${money(total(c))}`
    : money(total(c));

/** Variables de la plantilla «apartar»: nombre, consultorio, fecha y pago. */
const offerParams = (c: Charge, clinic: string) => [
  firstName(c),
  clinic,
  formatWhen(c.appointmentAt),
  amountText(c),
];

/** Zona del negocio: hora del centro de México, como `formatWhen`. */
const BUSINESS_TZ = "America/Mexico_City";
const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const timeFormat = new Intl.DateTimeFormat("es-MX", {
  timeZone: BUSINESS_TZ,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const longDayFormat = new Intl.DateTimeFormat("es-MX", {
  timeZone: BUSINESS_TZ,
  weekday: "long",
  day: "numeric",
  month: "long",
});
/**
 * D40: la fecha como se le dice a un cliente por WhatsApp, sin abreviaturas:
 * «jueves 17 de diciembre a las 11:00». Los botones de horario siguen con la
 * forma corta de `formatWhen` (WhatsApp corta el botón a 20 caracteres).
 */
export const patientWhen = (iso: string) =>
  `${longDayFormat.format(new Date(iso)).replace(",", "")} a las ${timeFormat.format(new Date(iso))}`;
/** AAAA-MM-DD del instante en la zona del negocio. */
export const businessDay = (at: Date) => dayFormat.format(at);
/** «17:00»: solo la hora, para plantillas que ya dicen «hoy» o «mañana». */
export const businessTime = (iso: string) => timeFormat.format(new Date(iso));

/**
 * Qué día es la cita respecto a ahora, en la zona del negocio: `today` (y aún
 * no pasa), `tomorrow` u `other`. Decide qué plantilla de hora sirve (D25).
 */
export function appointmentDay(
  appointmentAt: string,
  now: Date,
): "today" | "tomorrow" | "other" {
  const at = Date.parse(appointmentAt);
  if (!Number.isFinite(at) || at <= now.getTime()) return "other";
  const day = businessDay(new Date(at));
  if (day === businessDay(now)) return "today";
  // Mañana: el día del negocio siguiente (sin horario de verano desde 2022).
  if (day === businessDay(new Date(now.getTime() + 86_400_000)))
    return "tomorrow";
  return "other";
}

/**
 * Plantilla de la invitación, por día (D35): cita de HOY que aún no pasa →
 * `apartarHoy` («tu consulta de hoy a las…») si está configurada; cualquier
 * otro día → `apartar` («tu consulta es el…»). Una cita de hoy con solo
 * `apartar` configurada usa `apartar` (fecha completa: también es correcta).
 * Nunca la de hoy para otro día (su texto dice «hoy a las»).
 */
function offerTemplate(
  d: Pick<PatientFlowDeps, "send" | "now">,
  c: Charge,
): "apartar" | "apartarHoy" | "recordatorio" | "recordatorioHoy" | undefined {
  // Sin CLABE activa no se habla de pago: la plantilla de recordatorio solo
  // pide confirmar asistencia o cambiar (y dice «mañana» u «hoy»).
  if (c.flow?.attendanceOnly) {
    const day = appointmentDay(c.appointmentAt, d.now());
    if (day === "tomorrow" && d.send.hasTemplate("recordatorio"))
      return "recordatorio";
    if (day === "today" && d.send.hasTemplate("recordatorioHoy"))
      return "recordatorioHoy";
    return undefined;
  }
  if (
    appointmentDay(c.appointmentAt, d.now()) === "today" &&
    d.send.hasTemplate("apartarHoy")
  )
    return "apartarHoy";
  if (d.send.hasTemplate("apartar")) return "apartar";
  return undefined;
}

/** Pregunta que corresponde a cada paso; se repite si la respuesta no aplica. */
export function promptFor(
  step: FlowStep,
  c: Charge,
  clinic: string,
): PatientMessage {
  switch (step) {
    case "offer":
      if (c.flow?.attendanceOnly)
        return {
          text: `Hola ${firstName(c)} 👋\nTu cita en ${clinic} es el *${patientWhen(c.appointmentAt)}*.\n\n¿Nos confirmas que vienes?`,
          buttons: [
            { id: B.vengo, title: "Ahí estaré" },
            { id: B.cambiar, title: "Necesito cambiar" },
          ],
        };
      return {
        // Primero confirmar la cita; el pago es cómo se aparta. La plantilla
        // aprobada («apartar») no cambia: esto es solo el mensaje libre.
        text: `Hola ${firstName(c)} 👋\n¿Confirmas tu cita en ${clinic} el *${patientWhen(c.appointmentAt)}*?\n\nPara apartarla puedes pagar ${amountText(c)} con CoDi, el cobro digital del Banco de México.`,
        buttons: [
          { id: B.pagar, title: "Confirmar y apartar" },
          { id: B.cambiar, title: "Necesito cambiar" },
        ],
      };
    case "amount":
      return {
        text: "¿Cuánto quieres pagar ahora?",
        buttons: [
          { id: B.anticipo, title: `Anticipo ${money(c.depositMinor ?? 0)}` },
          { id: B.total, title: `Total ${money(total(c))}` },
        ],
      };
    case "codi":
      return {
        text: "¿Ya tienes CoDi en tu banco?",
        buttons: [
          { id: B.codiSi, title: "Sí, ya lo uso" },
          { id: B.codiAyuda, title: "Enséñame a activarlo" },
        ],
      };
    case "learn":
      return {
        text: "Es una sola vez:\n1. Abre la app de tu banco.\n2. Entra a *CoDi* y registra tu celular.\n3. Cuando llegue el cobro, toca *Pagar*.",
        buttons: [{ id: B.codiListo, title: "Ya lo activé" }],
      };
    case "method":
      return {
        text: "¿Cómo quieres pagar?",
        buttons: [
          { id: B.push, title: "Notificación al cel" },
          { id: B.qr, title: "Código QR" },
        ],
      };
    case "phone":
      return {
        text: `¿Te lo mando al *${maskPhone(c.patient.phone)}*? Debe ser el celular que registraste en CoDi.`,
        buttons: [
          { id: B.telSi, title: "Sí, ese" },
          { id: B.telOtro, title: "Usar otro" },
        ],
      };
    case "other_phone":
      return {
        text: "Escríbeme los 10 dígitos del celular que registraste en CoDi.",
      };
    case "waiting":
      // D29: venció y ya se le avisó: se repite la pregunta con sus botones.
      if (awaitingCodiChoice(c)) return codiExpiredPrompt(c);
      // Sin reintento automático: un cobro vencido aún puede pagarse tarde y
      // uno con resultado desconocido pudo llegar a pey. No se cobra dos veces.
      if (c.status === "expired")
        return {
          text: `Tu cobro venció sin pagarse. Para no cobrarte dos veces, ${clinic} te contactará para mandarte uno nuevo.`,
        };
      if (c.status === "rejected" || c.status === "unknown")
        return {
          text: `Tu cobro no salió. No se te cobró nada; ${clinic} te contactará para cobrarte.`,
        };
      return {
        text: "Ya te mandé tu cobro. Cuando el banco lo confirme te aviso por aquí.",
      };
    case "remind":
      // Recordatorio del día anterior: se repite si contesta otra cosa.
      return {
        text: `Hola ${firstName(c)} 👋\nTe recuerdo tu cita en ${clinic} el *${patientWhen(c.appointmentAt)}*.\n\n¿Nos vemos?`,
        buttons: [
          { id: B.vengo, title: "Ahí estaré" },
          { id: B.cambiar, title: "Necesito cambiar" },
        ],
      };
    case "paid":
    case "closed":
      if (c.flow?.attendanceOnly)
        return {
          text: `✅ Tu cita del *${patientWhen(c.appointmentAt)}* está confirmada.\n\nSi necesitas cambiarla, avísame.`,
          buttons: [{ id: B.cambiar, title: "Necesito cambiar" }],
        };
      return {
        text: `✅ Tu cita del *${patientWhen(c.appointmentAt)}* está apartada.\n\nSi necesitas cambiarla, avísame.`,
        buttons: [{ id: B.cambiar, title: "Necesito cambiar" }],
      };
    case "reschedule":
      return c.flow?.slots?.length
        ? {
            text: "¿Cuál de estos horarios te acomoda? Si ninguno te queda, escríbeme qué día prefieres.",
            buttons: c.flow.slots.map((at, i) => ({
              id: `pac_slot_${i}`,
              title: formatWhen(at).slice(0, 20),
            })),
          }
        : {
            text: `¿Qué día y hora te acomodan? Escríbemelo y le aviso a ${clinic}.`,
          };
    case "moving":
      return {
        text: `Le pedí a ${clinic} que confirme tu cambio. Te aviso por aquí.`,
      };
    case "handoff":
      return { text: `Ya le pasé tu mensaje a ${clinic}.` };
  }
}

/** Lo que hay que hacer después de guardar el paso. */
type FlowAction =
  | { kind: "none" }
  | { kind: "pay" }
  /** `stopCodi`: viene del aviso de vencimiento (D29): sin más avisos. */
  | { kind: "slots"; stopCodi?: boolean }
  /** D29: «Mandar otro código» / «Pagar después». */
  | { kind: "regenerate" }
  | { kind: "later" }
  | { kind: "move"; at: string }
  | { kind: "handoff"; text: string }
  | { kind: "confirmed" };

type FlowDecision = { change?: FlowChange; action: FlowAction };

const tenDigits = (text: string) => {
  const digits = text.replace(/\D/g, "").replace(/^(?:52)?(\d{10})$/, "$1");
  return /^\d{10}$/.test(digits) ? digits : null;
};

/**
 * Siguiente paso según el paso actual y la respuesta. Sin cambio = se repite
 * la pregunta del paso. Pura: no habla con nadie ni guarda nada.
 */
export function decide(c: Charge, input: PatientInput): FlowDecision {
  const step = c.flow?.step ?? "closed";
  const button = input.kind === "button" ? input.id : null;
  const text = input.kind === "text" ? input.text.trim().slice(0, 300) : "";
  const keep: FlowDecision = { action: { kind: "none" } };
  if (button === B.cambiar && ["offer", "paid", "remind"].includes(step))
    return {
      change: {
        step: "reschedule",
        ...(step === "remind" ? { confirmed: "reschedule" } : {}),
      },
      action: { kind: "slots" },
    };
  switch (step) {
    case "offer":
      // Sin CLABE activa la cita solo se confirma, nunca se cobra. «Sí,
      // confirmo» de las plantillas lleva el payload de «pagar»: también
      // confirma (p. ej. el recordatorio de cita sin confirmar, D30).
      if (c.flow?.attendanceOnly)
        return button === B.vengo || button === B.pagar
          ? {
              change: { step: "closed", confirmed: "yes" },
              action: { kind: "confirmed" },
            }
          : keep;
      if (button !== B.pagar) return keep;
      return c.depositMinor
        ? { change: { step: "amount" }, action: { kind: "none" } }
        : {
            change: { step: "codi", amountMinor: total(c) },
            action: { kind: "none" },
          };
    case "amount":
      if (button === B.anticipo && c.depositMinor)
        return {
          change: { step: "codi", amountMinor: c.depositMinor },
          action: { kind: "none" },
        };
      if (button === B.total)
        return {
          change: { step: "codi", amountMinor: total(c) },
          action: { kind: "none" },
        };
      return keep;
    case "codi":
      if (button === B.codiSi)
        return { change: { step: "method" }, action: { kind: "none" } };
      if (button === B.codiAyuda)
        return { change: { step: "learn" }, action: { kind: "none" } };
      return keep;
    case "learn":
      return button === B.codiListo
        ? { change: { step: "method" }, action: { kind: "none" } }
        : keep;
    case "method":
      if (button === B.push)
        return { change: { step: "phone" }, action: { kind: "none" } };
      if (button === B.qr)
        return {
          change: { step: "waiting", payMethod: "qr" },
          action: { kind: "pay" },
        };
      // D33: tras un push rechazado se ofrece «Usar otro número» aquí.
      if (button === B.telOtro)
        return { change: { step: "other_phone" }, action: { kind: "none" } };
      return keep;
    case "phone":
      if (button === B.telSi)
        return {
          change: {
            step: "waiting",
            payMethod: "push",
            payPhone: c.patient.phone,
          },
          action: { kind: "pay" },
        };
      if (button === B.telOtro)
        return { change: { step: "other_phone" }, action: { kind: "none" } };
      return keep;
    case "other_phone": {
      const phone = tenDigits(text);
      return phone
        ? {
            change: { step: "waiting", payMethod: "push", payPhone: phone },
            action: { kind: "pay" },
          }
        : keep;
    }
    case "waiting":
      // D29: solo con el aviso de vencimiento ya enviado y sin pagar.
      if (!awaitingCodiChoice(c)) return keep;
      if (button === B.otroCodigo) return { action: { kind: "regenerate" } };
      if (button === B.despues) return { action: { kind: "later" } };
      if (button === B.cambiar)
        return {
          change: { step: "reschedule" },
          action: { kind: "slots", stopCodi: true },
        };
      return keep;
    case "remind":
      return button === B.vengo
        ? {
            change: { step: "closed", confirmed: "yes" },
            action: { kind: "confirmed" },
          }
        : keep;
    case "reschedule": {
      const slot = button ? SLOT_BUTTON.exec(button) : null;
      const at = slot ? c.flow?.slots?.[Number(slot[1])] : undefined;
      if (at)
        return { change: { step: "moving" }, action: { kind: "move", at } };
      return text
        ? { change: { step: "handoff" }, action: { kind: "handoff", text } }
        : keep;
    }
    case "handoff":
      return text ? { action: { kind: "handoff", text } } : keep;
    default:
      return keep;
  }
}

export type PatientFlowDeps = {
  store: PaymentStore;
  gateway: PaymentGateway;
  send: PatientSender;
  now: () => Date;
  simulated: boolean;
  /** Nombre del consultorio que ve el paciente. */
  clinic: (c: Charge) => Promise<string>;
  /**
   * Aviso a la app (`patient.alert` en el outbox: SSE y push). Si falla no
   * frena la conversación del paciente.
   */
  alert?: (c: Charge, kind: PatientAlertKind, planId?: string) => Promise<void>;
  /** Hasta 3 horarios libres del calendario conectado; vacío si no hay. */
  slots?: (c: Charge) => Promise<string[]>;
  /**
   * Deja a la operadora un plan «Mover cita» por aprobar. Devuelve el id del
   * plan (o true) si quedó guardado; false si no se pudo.
   */
  proposeMove?: (c: Charge, at: string) => Promise<boolean | string>;
  /**
   * Ventana de 24 h de WhatsApp (`patient_inbox`). Sin ella los mensajes
   * libres por iniciativa del consultorio no salen (solo plantillas).
   */
  window?: PatientWindow;
  /** Un aviso no salió por ventana cerrada sin plantilla (log sin datos). */
  skipped?: (purpose: PatientPurpose) => void;
  /**
   * D41: tope de la demo. Con la cuenta en el tope no sale ninguna plantilla
   * (solo texto libre dentro de la ventana de 24 h, que no cuesta); cada
   * plantilla aceptada suma su costo. Sin esto, sin tope.
   */
  templates?: TemplateBudget;
};

/** No se le pudo escribir: el motivo va al resultado que ve la operadora. */
export type PatientUnreachable = { reason: string };

/** Avisa a la operadora en la app (`patient.alert`: SSE y push), si hay outbox. */
async function tell(
  d: Pick<PatientFlowDeps, "alert">,
  c: Charge,
  kind: PatientAlertKind,
  planId?: string,
): Promise<void> {
  await d.alert?.(c, kind, planId).catch(() => undefined);
}

/** ¿El paciente sigue aceptando mensajes? (BAJA lo retira en todos los consultorios). */
async function hasConsent(store: PaymentStore, c: Charge): Promise<boolean> {
  const patient = (await store.patients(c.patient.phone))[0];
  return Boolean(patient?.consent);
}

/**
 * Manda la invitación a apartar: plantilla aprobada; sin ella, el mismo
 * mensaje con botones dentro de la ventana de 24 h; si tampoco, no se manda y
 * devuelve el motivo. false si WhatsApp no lo aceptó.
 */
export async function offerToPatient(
  d: Pick<
    PatientFlowDeps,
    "send" | "clinic" | "simulated" | "now" | "window" | "skipped" | "templates"
  >,
  c: Charge,
): Promise<boolean | PatientUnreachable> {
  if (d.simulated) return true;
  const configured = offerTemplate(d, c);
  // D41: en el tope de la demo la plantilla no sale; la ventana sí.
  const capped =
    Boolean(configured) && !(await templateAllowed(d.templates, c.operatorId));
  const template = capped ? undefined : configured;
  const channel = await patientChannel(d, c.patient.phone, Boolean(template));
  if (channel.kind === "none") {
    d.skipped?.("offer");
    // Hay plantilla, pero solo para citas de hoy: se dice tal cual (D25).
    return {
      reason: capped
        ? DEMO_LIMIT_REASON
        : !c.flow?.attendanceOnly &&
            !template &&
            d.send.hasTemplate("apartarHoy")
          ? WINDOW_CLOSED_TODAY_ONLY_REASON
          : channel.reason,
    };
  }
  const clinic = await d.clinic(c);
  try {
    // «Sí, confirmo» lleva el mismo payload que «Confirmar y apartar»: el
    // flujo sigue con anticipo/total y CoDi como mensajes libres (D25).
    if (channel.kind === "template" && template) {
      const sent = await d.send.sendTemplate(
        c.patient.phone,
        template,
        template === "apartar"
          ? offerParams(c, clinic)
          : [firstName(c), clinic, businessTime(c.appointmentAt)],
        c.flow?.attendanceOnly ? [B.vengo, B.cambiar] : [B.pagar, B.cambiar],
      );
      if (sent) await templateSpent(d.templates, c.operatorId);
      return sent;
    }
    await d.send.send(c.patient.phone, promptFor("offer", c, clinic));
    return true;
  } catch {
    return false;
  }
}

const plainText = (v: string) =>
  v
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[¡!¿?.,;:«»"()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * D36: ¿el texto dice que ya pagó? («ya pagué», «ya te pagué mira», «listo,
 * pagado», «ya hice el pago»…). Sin modelo; solo para contestarle que el
 * banco lo confirma. Nunca cuenta como pago.
 */
export function claimsPaid(text: string): boolean {
  const t = plainText(text);
  return (
    /\bya (te |le |les )?(pague|pagamos|pagado|deposite|transferi|hice (el|la) (pago|transferencia))\b/.test(
      t,
    ) ||
    /\bya (esta|quedo) (pagado|pagada|el pago)\b/.test(t) ||
    /\blisto (ya )?pagad[oa]\b/.test(t) ||
    /\bpago (hecho|realizado|listo)\b/.test(t)
  );
}

/** Pasos con un cobro por pagar en curso (D36). */
const PAYING_STEPS: readonly FlowStep[] = [
  "offer",
  "amount",
  "codi",
  "learn",
  "method",
  "phone",
  "other_phone",
  "waiting",
];

/** ¿Tiene un cobro vivo sin pagar en el que un «ya pagué» tiene sentido? */
function awaitingPayment(c: Charge): boolean {
  return (
    !c.flow?.attendanceOnly &&
    !c.flow?.offerPending &&
    PAYING_STEPS.includes(c.flow?.step ?? "closed") &&
    [
      "offered",
      "sending",
      "pending",
      "unknown",
      "expired",
      "rejected",
    ].includes(c.status)
  );
}

export const PAID_CLAIM_TEXT =
  "Gracias. En cuanto el banco confirme tu pago te aviso por aquí.";

/**
 * D36: respuesta a un «ya pagué» o a una imagen: el pago solo cuenta cuando
 * el banco lo confirma. Repite los botones del paso si los tiene.
 */
export function paidClaimReply(c: Charge, clinic: string): PatientMessage {
  const step = c.flow?.step ?? "closed";
  const buttons = promptFor(step, c, clinic).buttons;
  if (!buttons?.length) return { text: PAID_CLAIM_TEXT };
  return {
    text:
      step === "waiting"
        ? PAID_CLAIM_TEXT
        : `${PAID_CLAIM_TEXT} Si aún no te llega el cobro, elige cómo pagar.`,
    buttons,
  };
}

/** Atiende un mensaje del paciente. false si no tiene una cita abierta. */
export async function handlePatientMessage(
  d: PatientFlowDeps,
  message: PatientInboxMessage,
): Promise<boolean> {
  const charge = await d.store.activeFlow(message.phone);
  if (!charge?.flow) return false;
  // BAJA (o la operadora retiró el permiso): se cierra sin contestar.
  if (!(await hasConsent(d.store, charge))) {
    await d.store.advanceFlow(
      charge.id,
      charge.flow.step,
      { step: "closed" },
      d.now(),
    );
    return true;
  }
  const decision = decide(charge, message.input);
  const reply = async (m: PatientMessage) => {
    if (!d.simulated) await d.send.send(message.phone, m);
  };
  // D36: una imagen o un «ya pagué» que no responde al paso. Nunca cuenta
  // como pago (solo el webhook firmado de pey): se le dice que el banco lo
  // confirma, una vez cada 10 min por cobro. Una imagen sin cobro por pagar
  // no tiene respuesta.
  const input = message.input;
  const claim =
    input.kind === "media" || (input.kind === "text" && claimsPaid(input.text));
  if (claim && !decision.change && decision.action.kind === "none") {
    if (awaitingPayment(charge)) {
      const first = await (
        d.store.claimPaidAck?.(charge.id, d.now()) ?? Promise.resolve(false)
      ).catch(() => false);
      if (!first) return true;
      await markReadAndTyping(d, message);
      await reply(paidClaimReply(charge, await d.clinic(charge)));
      return true;
    }
    if (input.kind === "media") return true;
  }
  // Palomitas azules y «escribiendo…» antes de preparar la respuesta (D28).
  await markReadAndTyping(d, message);
  const clinic = await d.clinic(charge);
  const from = charge.flow.step;
  if (decision.change) {
    let change = decision.change;
    if (decision.action.kind === "slots") {
      const slots = (await d.slots?.(charge).catch(() => [])) ?? [];
      change = { ...change, slots: slots.slice(0, 3) };
    }
    if (!(await d.store.advanceFlow(charge.id, from, change, d.now())))
      return true; // Otro mensaje ya movió el flujo: no se responde doble.
    const next: Charge = {
      ...charge,
      ...pickCharge(change),
      flow: { ...charge.flow, ...change, updatedAt: d.now().toISOString() },
    };
    await act(d, next, decision.action, clinic, reply);
    if (decision.action.kind === "none")
      await reply(promptFor(change.step, next, clinic));
    return true;
  }
  if (
    decision.action.kind === "handoff" ||
    decision.action.kind === "regenerate" ||
    decision.action.kind === "later"
  ) {
    await act(d, charge, decision.action, clinic, reply);
    return true;
  }
  await reply(promptFor(from, charge, clinic));
  // La invitación que estaba pendiente acaba de salir como respuesta (D24).
  if (from === "offer" && charge.flow.offerPending && !d.simulated) {
    await d.store
      .markOfferPending(charge.id, false, d.now())
      .catch(() => false);
    await markOffered(d.store, charge.id, d.now());
  }
  return true;
}

/**
 * Worker (D29): avisos de la solicitud CoDi en curso, por mensaje libre dentro
 * de la ventana de 24 h (sin ventana o con BAJA no sale nada). Cada aviso se
 * reclama en el cobro antes de mandarlo: una sola vez por solicitud, aunque el
 * worker se reinicie o dos ciclos se crucen. Un pago, una cancelación o
 * «Pagar después» lo detienen todo. Devuelve cuántos salieron.
 */
export async function deliverCodiNotices(d: PatientFlowDeps): Promise<number> {
  if (d.simulated || !d.store.codiNotices || !d.store.claimCodiNotice) return 0;
  const now = d.now();
  const t = now.getTime();
  let sent = 0;
  for (const c of await d.store.codiNotices(now)) {
    const codi = c.flow?.codi ?? {};
    const expires = c.expiresAt ? Date.parse(c.expiresAt) : Number.NaN;
    if (
      c.flow?.step !== "waiting" ||
      codi.later ||
      !c.expiresAt ||
      !Number.isFinite(expires) ||
      (c.status !== "pending" && c.status !== "expired") ||
      c.attendance === "cancelled" ||
      t - expires > CODI_NOTICE_HORIZON_MS
    )
      continue;
    let kind: "warnedAt" | "expiredAt" | "nudgedAt";
    let message: PatientMessage;
    if (!codi.expiredAt && t >= expires + CODI_EXPIRED_GRACE_MS) {
      kind = "expiredAt";
      message = codiExpiredPrompt(c);
    } else if (
      codi.expiredAt &&
      !codi.nudgedAt &&
      t >= Date.parse(codi.expiredAt) + CODI_NUDGE_AFTER_MS
    ) {
      kind = "nudgedAt";
      message = codiExpiredPrompt(c, true);
    } else if (
      !codi.warnedAt &&
      !codi.expiredAt &&
      t >= expires - CODI_WARN_BEFORE_MS &&
      t < expires - 30_000
    ) {
      kind = "warnedAt";
      message = codiWarning(c);
    } else continue;
    if (!(await hasConsent(d.store, c))) continue;
    const channel = await patientChannel(d, c.patient.phone, false);
    if (channel.kind === "none") continue;
    if (!(await d.store.claimCodiNotice(c.id, kind, c.expiresAt, now)))
      continue;
    try {
      await d.send.send(c.patient.phone, message);
      sent++;
    } catch {
      // Reclamado: no se reintenta (una sola vez, aunque no haya salido).
    }
    // Sin respuesta al aviso de vencimiento: ella decide (recordar, cancelar
    // o dejarlo). Después de esto no sale nada más.
    if (kind === "nudgedAt") await tell(d, c, "payment_unanswered");
  }
  return sent;
}

/** «La misma invitación»: cliente, instante de la cita y montos. */
const offerKey = (c: Charge) =>
  JSON.stringify([
    c.patient.phone,
    Date.parse(c.appointmentAt),
    c.amountMinor,
    c.depositMinor ?? 0,
    total(c),
  ]);

/**
 * Worker (D24): manda las invitaciones a apartar que no salieron por la
 * ventana cerrada, en cuanto se puede (el cliente escribió o ya hay plantilla
 * aprobada). Solo cobros `offered` en el paso `offer`, con cita futura, sin
 * cancelar y con permiso; cada una una sola vez (desmarcar es el reclamo), en
 * orden de cita, y un duplicado idéntico (mismo cliente, hora y monto) no se
 * manda. Con la ventana cerrada no hace nada ni deja log. Devuelve cuántas
 * salieron.
 */
export async function deliverPendingOffers(
  d: Pick<
    PatientFlowDeps,
    "store" | "send" | "clinic" | "simulated" | "now" | "window"
  >,
): Promise<number> {
  const now = d.now();
  const byPhone = new Map<string, Charge[]>();
  for (const c of await d.store.pendingOffers(now)) {
    if (
      c.status !== "offered" ||
      c.flow?.step !== "offer" ||
      !c.flow.offerPending ||
      c.attendance === "cancelled" ||
      !(Date.parse(c.appointmentAt) > now.getTime())
    )
      continue;
    byPhone.set(c.patient.phone, [...(byPhone.get(c.patient.phone) ?? []), c]);
  }
  let sent = 0;
  for (const [phone, offers] of byPhone) {
    const [first] = offers;
    if (!first) continue;
    // BAJA o sin permiso: nunca se manda y no queda nada pendiente.
    if (!(await hasConsent(d.store, first))) {
      for (const c of offers)
        await d.store.markOfferPending(c.id, false, now).catch(() => false);
      continue;
    }
    // Con ventana cerrada, solo si alguna sale por plantilla.
    const channel = await patientChannel(
      d,
      phone,
      offers.some((c) => offerTemplate(d, c)),
    );
    if (channel.kind === "none") continue;
    // Las invitaciones que ya salieron (sin marca) cuentan como enviadas.
    const delivered = new Set(
      (await d.store.list({ phone, status: "offered", limit: 50 }))
        .filter((c) => c.flow?.step === "offer" && !c.flow.offerPending)
        .map(offerKey),
    );
    for (const c of offers.sort(
      (a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt),
    )) {
      if (!(await d.store.markOfferPending(c.id, false, now))) continue;
      // Se canceló entre la lectura y el reclamo (p. ej. la corrigió otro
      // plan, D32): una invitación de un cobro cancelado nunca sale.
      const fresh = await d.store.get(c.id).catch(() => null);
      if (
        fresh?.status !== "offered" ||
        fresh.attendance === "cancelled" ||
        fresh.flow?.step !== "offer"
      )
        continue;
      const key = offerKey(c);
      if (delivered.has(key)) continue;
      delivered.add(key);
      const result = await offerToPatient(d, c);
      if (typeof result === "object") {
        // La ventana se cerró a medio camino: queda pendiente otra vez.
        await d.store.markOfferPending(c.id, true, now).catch(() => false);
        break;
      }
      // WhatsApp no la aceptó: no se reintenta sola (el cobro sigue
      // ofrecido; «Recuérdale» la vuelve a intentar).
      if (result) {
        sent++;
        // Salió tarde: cuenta para la regla de un solo recordatorio (D30).
        await markReoffered(d.store, c.id, now);
        await markOffered(d.store, c.id, now);
      }
    }
  }
  return sent;
}

const pickCharge = (change: FlowChange) => ({
  ...(change.amountMinor !== undefined
    ? { amountMinor: change.amountMinor }
    : {}),
  ...(change.payMethod ? { payMethod: change.payMethod } : {}),
  ...(change.payPhone ? { payPhone: change.payPhone } : {}),
});

async function act(
  d: PatientFlowDeps,
  c: Charge,
  action: FlowAction,
  clinic: string,
  reply: (m: PatientMessage) => Promise<void>,
): Promise<void> {
  switch (action.kind) {
    case "pay":
      return pay(d, c, clinic, reply);
    case "slots":
      if (action.stopCodi)
        await d.store.stopCodiNotices?.(c.id, d.now()).catch(() => false);
      return reply(promptFor("reschedule", c, clinic));
    case "regenerate":
      return regenerateCodi(d, c, clinic, reply);
    case "later":
      // Una sola alerta: solo quien marca «Pagar después» la manda.
      if (await d.store.stopCodiNotices?.(c.id, d.now()).catch(() => false))
        await tell(d, c, "payment_unanswered");
      return reply({
        text: `Va. Cuando quieras pagar, escríbele a ${clinic}.`,
      });
    case "move": {
      const proposed = (await d.proposeMove?.(c, action.at)) ?? false;
      if (proposed) {
        // El plan ya avisa por sí mismo (plan.created); aquí solo el aviso
        // al cobro, para la app.
        await d
          .alert?.(
            c,
            "move_requested",
            typeof proposed === "string" ? proposed : undefined,
          )
          .catch(() => undefined);
        return reply({
          text: `Le pedí a ${clinic} que confirme tu cambio al *${patientWhen(action.at)}*.\n\nTe aviso por aquí.`,
        });
      }
      // Sin plan no hay nada que esperar: la conversación pasa al
      // consultorio y el cobro no se queda en `moving`.
      await d.store
        .advanceFlow(c.id, "moving", { step: "handoff" }, d.now())
        .catch(() => false);
      await tell(d, c, "move_requested");
      return reply(promptFor("handoff", c, clinic));
    }
    case "handoff":
      await tell(d, c, "patient_message");
      return reply(promptFor("handoff", c, clinic));
    case "confirmed":
      await tell(d, c, "attendance_confirmed");
      return reply({ text: `¡Perfecto, ${firstName(c)}! Te esperamos. 🙌` });
    case "none":
      return;
  }
}

/** Crea el cobro que eligió el paciente (push o QR) y le explica qué sigue. */
async function pay(
  d: PatientFlowDeps,
  c: Charge,
  clinic: string,
  reply: (m: PatientMessage) => Promise<void>,
): Promise<void> {
  const charge = await d.store.startPayment(c.id, d.now());
  if (!charge) return;
  await sendCodi(d, charge, clinic, reply);
}

/**
 * D29: «Mandar otro código». Primero se le pregunta a pey por la solicitud
 * anterior: pagada → no se crea otra (cuenta solo con el webhook firmado, como
 * siempre); sin respuesta clara → no se crea otra, el consultorio lo
 * contacta; sin pagar → otra solicitud en el MISMO cobro (máximo 2).
 */
async function regenerateCodi(
  d: PatientFlowDeps,
  c: Charge,
  clinic: string,
  reply: (m: PatientMessage) => Promise<void>,
): Promise<void> {
  const stop = () =>
    d.store.stopCodiNotices?.(c.id, d.now()).catch(() => false) ??
    Promise.resolve(false);
  if (!canRetryCodi(c) || !c.expiresAt || !d.store.restartCodi) {
    if (await stop()) await tell(d, c, "payment_unanswered");
    return reply({
      text:
        c.payMethod === "qr" && (c.flow?.codi?.retries ?? 0) < MAX_CODI_RETRIES
          ? `No puedo revisar tu código QR anterior. Para no cobrarte dos veces, ${clinic} te contactará.`
          : `Ya te mandé varios códigos. Para no cobrarte de más, ${clinic} te contactará.`,
    });
  }
  const previous = lapsedUncertain(c)
    ? "unpaid"
    : await previousCodi(d.gateway, c);
  if (previous === "paid") {
    await stop();
    return reply({
      text: "Tu pago ya aparece en el banco. En cuanto se confirme te aviso por aquí.",
    });
  }
  if (previous === "unknown") {
    await stop();
    await tell(d, c, "payment_unknown");
    return reply({
      text: `No pude revisar tu código anterior. Para no cobrarte dos veces, ${clinic} te contactará.`,
    });
  }
  const restarted = await d.store.restartCodi(c.id, c.expiresAt, d.now());
  // Otro mensaje ya lo pidió (o cambió el cobro): no se crea doble.
  if (!restarted) return;
  await sendCodi(d, restarted, clinic, reply);
}

/** Lo que dice pey de la solicitud anterior (push: por su transactionId). */
async function previousCodi(
  gateway: PaymentGateway,
  c: Charge,
): Promise<"paid" | "unpaid" | "unknown"> {
  if (!c.transactionId) return "unknown";
  try {
    const tx = await gateway.get(c.transactionId);
    if (!tx || tx.id !== c.transactionId) return "unknown";
    return tx.status === "PAID" ? "paid" : "unpaid";
  } catch {
    return "unknown";
  }
}

/** Manda la solicitud CoDi (QR o push) de un cobro ya en `sending`. */
async function sendCodi(
  d: PatientFlowDeps,
  charge: Charge,
  clinic: string,
  reply: (m: PatientMessage) => Promise<void>,
): Promise<void> {
  const amount = money(charge.amountMinor);
  if (charge.payMethod === "qr" && d.gateway.createQr) {
    let result: Awaited<ReturnType<NonNullable<PaymentGateway["createQr"]>>> = {
      status: "unknown",
    };
    try {
      result = await d.gateway.createQr(charge);
    } catch {}
    await d.store.creationResult(
      charge.id,
      result.status === "accepted"
        ? { status: "accepted", qrId: result.qrId }
        : result,
      d.now(),
    );
    if (result.status === "accepted") {
      if (result.image && !d.simulated) {
        try {
          await d.send.sendImage(
            charge.patient.phone,
            result.image,
            `Tu código QR CoDi de *${amount}*. Ábrelo desde tu app del banco → CoDi → leer QR (puedes elegirlo de tu galería). Vence en 10 min.`,
          );
        } catch {
          // La imagen no salió (inválida o WhatsApp no la aceptó): el cliente
          // no puede pagar sin ella. Se le dice y la profesional lo sabe; no
          // se crea otro cobro (el QR ya existe en pey y vence solo).
          await reply({
            text: `No pude mandarte el código QR. ${clinic} te contactará para cobrarte.`,
          }).catch(() => undefined);
          await tell(d, charge, "payment_failed");
          return;
        }
      } else
        await reply({
          text: `Tu QR de ${amount} está listo, pero no pude mandarte la imagen. Pídelo a ${clinic} o elige notificación.`,
        });
      await tell(d, charge, "payment_sent");
      return;
    }
    await reply({
      text: `No pude generar tu QR. ${clinic} te contactará para cobrarte.`,
    });
    await tell(d, charge, "payment_failed");
    return;
  }
  let result: Awaited<ReturnType<PaymentGateway["create"]>> = {
    status: "unknown",
  };
  try {
    result = await d.gateway.create({
      ...charge,
      patient: {
        ...charge.patient,
        phone: charge.payPhone ?? charge.patient.phone,
      },
    });
  } catch {}
  await d.store.creationResult(charge.id, result, d.now());
  if (result.status === "accepted") {
    await reply({
      text: `Te mandé tu cobro CoDi de *${amount}*.\n\n1. Abre la app de tu banco.\n2. Toca *Pagar*.\n\nVence en 10 min.`,
    });
    await tell(d, charge, "payment_sent");
    return;
  }
  if (result.status === "unknown") {
    // pey no contestó claro (timeout o respuesta rara), pero la solicitud
    // pudo salir (D31). No se le dice que falló ni se alarma a la operadora:
    // si paga, el webhook lo concilia; si no, al vencer queda `expired`
    // (`expireUncertain`) y recibe el aviso con «Mandar otro código».
    await reply({
      text: `Te mandé tu cobro CoDi de *${amount}*.\n\n1. Abre la app de tu banco.\n2. Si te aparece, toca *Pagar*.\n\nVence en 10 min. Si no te aparece, al vencer te ofrezco otro.`,
    });
    return;
  }
  // D33: pey rechazó el push (típicamente ese celular no tiene CoDi). No hay
  // solicitud en pey, así que el MISMO cobro se reabre para pagar con QR u
  // otro celular, dentro del tope de reintentos. La profesional se entera
  // igual (`payment_failed`).
  const reopened = await d.store
    .reopenRejectedCodi?.(charge.id, d.now())
    .catch(() => null);
  await tell(d, charge, "payment_failed");
  if (reopened) {
    await reply(rejectedPushPrompt(charge));
    return;
  }
  await reply({
    text: `No pude mandarte el cobro. ${clinic} te contactará.`,
  });
}

/** D33: el push no llegó a ese número; seguir con QR u otro celular. */
export function rejectedPushPrompt(c: Charge): PatientMessage {
  return {
    text: `No pude mandarte el cobro CoDi al *${maskPhone(c.payPhone ?? c.patient.phone)}*: ese número no lo recibió (puede que no tenga CoDi activado). No se te cobró nada. ¿Cómo quieres seguir?`,
    buttons: [
      { id: B.qr, title: "Código QR" },
      { id: B.telOtro, title: "Usar otro número" },
    ],
  };
}

/**
 * Comprobante al paciente cuando el banco confirma el pago. Solo existe como
 * mensaje libre: con la ventana cerrada no se intenta y la operadora recibe
 * `patient_unreachable` (el «¡Ya cayó!» le llega igual).
 */
export async function sendReceipt(
  d: Pick<
    PatientFlowDeps,
    | "send"
    | "clinic"
    | "simulated"
    | "store"
    | "now"
    | "window"
    | "skipped"
    | "alert"
  >,
  c: Charge,
): Promise<void> {
  if (!c.flow) return;
  const step = c.flow.step;
  if (!(await d.store.advanceFlow(c.id, step, { step: "paid" }, d.now())))
    return;
  if (d.simulated) return;
  if ((await patientChannel(d, c.patient.phone)).kind === "none") {
    d.skipped?.("receipt");
    await tell(d, c, "patient_unreachable");
    return;
  }
  const clinic = await d.clinic(c);
  await d.send
    .send(c.patient.phone, {
      text: `✅ *Pago recibido*\nTu cita del *${patientWhen(c.appointmentAt)}* quedó apartada.\n\n*Comprobante*\n${c.concept} · ${clinic}\n${money(c.amountMinor)} con CoDi, confirmado por el banco.\n\n¡Muchas gracias, ${firstName(c)}!`,
    })
    .catch(() => undefined);
}

/**
 * Recordatorio del día anterior con «Ahí estaré» / «Necesito cambiar»:
 * plantilla aprobada; sin ella, el mismo recordatorio con botones dentro de
 * la ventana de 24 h. Si no se puede ninguno, se marca como intentado (no se
 * repite cada ciclo) y la operadora recibe `patient_unreachable`. Si el
 * paciente escribe después, el flujo le contesta con el mismo recordatorio.
 */
export async function sendConfirmation(
  d: Pick<
    PatientFlowDeps,
    | "send"
    | "clinic"
    | "simulated"
    | "store"
    | "now"
    | "window"
    | "skipped"
    | "alert"
    | "templates"
  >,
  c: Charge,
): Promise<boolean> {
  // D36: pagó dentro de las 36 h antes de la cita: pagar ya fue su
  // confirmación. Queda confirmada sin escribirle (no sale «¿Confirmas tu
  // asistencia?» poco después de «✅ Pago recibido»).
  if (paidInReminderWindow(c)) {
    await d.store.confirmByPayment?.(c.id, d.now()).catch(() => false);
    return false;
  }
  if (!(await hasConsent(d.store, c))) return false;
  if (!(await d.store.claimConfirmation(c.id, d.now()))) return false;
  if (d.simulated) return true;
  // Las plantillas dicen «mañana a las» o «hoy a las»: solo la que corresponde
  // al día de la cita, y la variable es solo la hora (D25).
  const day = appointmentDay(c.appointmentAt, d.now());
  const configured =
    day === "tomorrow" && d.send.hasTemplate("recordatorio")
      ? "recordatorio"
      : day === "today" && d.send.hasTemplate("recordatorioHoy")
        ? "recordatorioHoy"
        : undefined;
  // D41: en el tope de la demo solo sale dentro de la ventana.
  const template =
    configured && (await templateAllowed(d.templates, c.operatorId))
      ? configured
      : undefined;
  const channel = await patientChannel(d, c.patient.phone, Boolean(template));
  if (channel.kind === "none") {
    d.skipped?.("confirmation");
    await tell(d, c, "patient_unreachable");
    return false;
  }
  const clinic = await d.clinic(c);
  try {
    if (channel.kind === "template" && template) {
      const sent = await d.send.sendTemplate(
        c.patient.phone,
        template,
        [firstName(c), clinic, businessTime(c.appointmentAt)],
        [B.vengo, B.cambiar],
      );
      if (sent) await templateSpent(d.templates, c.operatorId);
      return sent;
    }
    await d.send.send(c.patient.phone, promptFor("remind", c, clinic));
    return true;
  } catch {
    return false;
  }
}

/**
 * Recordatorio de pago que programó la operadora (`Recordar`): plantilla de
 * recordatorio aprobada; sin ella, un texto libre dentro de la ventana de
 * 24 h; si tampoco, no sale y la operadora recibe `patient_unreachable`.
 * Consentimiento y estado del cobro los revisa `runPaymentMaintenance`.
 */
export async function sendPaymentReminder(
  d: Pick<
    PatientFlowDeps,
    "now" | "window" | "skipped" | "alert" | "templates"
  > & {
    /** Plantilla aprobada de recordatorio; sin ella, undefined. */
    template?: (phone: string) => Promise<boolean>;
    /** Mensajes libres al paciente; sin ellos, solo plantilla. */
    send?: Pick<PatientSender, "send">;
  },
  c: Charge,
): Promise<boolean> {
  // D41: en el tope de la demo la plantilla no sale; la ventana sí.
  const template =
    d.template && (await templateAllowed(d.templates, c.operatorId))
      ? d.template
      : undefined;
  const channel = await patientChannel(
    // Sin cómo mandar texto libre, la ventana no sirve: cuenta como cerrada.
    d.send && d.window ? { window: d.window, now: d.now } : { now: d.now },
    c.patient.phone,
    Boolean(template),
  );
  if (channel.kind === "template" && template) {
    const sent = await template(c.patient.phone).catch(() => false);
    if (sent) await templateSpent(d.templates, c.operatorId);
    return sent;
  }
  if (channel.kind !== "window" || !d.send) {
    d.skipped?.("payment_reminder");
    await tell(d, c, "patient_unreachable");
    return false;
  }
  try {
    await d.send.send(c.patient.phone, {
      text: `Hola ${firstName(c)} 👋\nTe recuerdo tu pago pendiente de *${money(c.amountMinor)}* (${c.concept}) con CoDi.\n\nÁbrelo en la app de tu banco y toca *Pagar*.`,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * D39: el aviso de «tu cita quedó». Elegir el horario ya confirmó la cita; si
 * tiene un cobro sin pagar, se le ofrece apartarla de una vez con el mismo
 * botón de la invitación. No pagar no cambia nada: sigue confirmada.
 */
export function movedMessage(c: Charge): PatientMessage {
  const done = `✅ Listo, tu cita quedó el *${patientWhen(c.appointmentAt)}*.\n¡Te esperamos!`;
  const payable =
    c.status === "offered" &&
    c.flow?.step === "offer" &&
    !c.flow.attendanceOnly &&
    total(c) > 0;
  if (!payable) return { text: done };
  return {
    text: `${done}\n\nSi gustas apartarla de una vez, puedes pagar ${amountText(c)} con CoDi. Si no, así queda confirmada.`,
    buttons: [{ id: B.pagar, title: "Apartar ahora" }],
  };
}

/**
 * Ejecuta el «Mover cita» que aprobó la operadora y avisa al paciente (solo
 * mensaje libre, dentro de la ventana de 24 h). Si no se le pudo avisar, el
 * resultado lo dice.
 */
export async function moveAppointment(
  d: Pick<
    PatientFlowDeps,
    "send" | "store" | "now" | "simulated" | "window" | "skipped"
  >,
  step: { chargeId: string; at: string },
  calendar?: (c: Charge) => Promise<string>,
): Promise<string> {
  const previous = await d.store.get(step.chargeId).catch(() => null);
  const charge = await d.store.reschedule(step.chargeId, step.at, d.now());
  if (!charge) return "⚠️ Esa cita ya no se puede mover.";
  const when = formatWhen(step.at);
  let told = " y le avisé";
  if (!d.simulated) {
    const channel = await patientChannel(d, charge.patient.phone);
    if (channel.kind === "none") {
      d.skipped?.("move");
      told = `. ⚠️ No le avisé: ${channel.reason}. Avísale tú del nuevo horario`;
    } else
      told = await d.send.send(charge.patient.phone, movedMessage(charge)).then(
        () => " y le avisé",
        () =>
          ". ⚠️ No le avisé: WhatsApp no aceptó el mensaje. Avísale tú del nuevo horario",
      );
  }
  // El calendario conectado solo acepta crear eventos (no hay herramienta
  // para moverlo ni borrarlo): se agenda el nuevo, su id queda en el cobro
  // para que la confirmación no cree otro (D37), y se le pide a la operadora
  // quitar el viejo si lo tenía.
  const agenda = calendar
    ? `\n${await calendar(charge)}\nSi tenías la cita anterior${previous ? ` (${formatWhen(previous.appointmentAt)})` : ""} en tu calendario, bórrala: no puedo quitarla por ti.`
    : "";
  return `📅 Moví la cita de *${charge.patient.alias}* al ${when}${told}.${agenda}`;
}

/**
 * Un cambio sin plan que lo respalde se suelta después de esto (el plan
 * «Mover cita» vence a las 2 h; aquí un margen para que el worker lo vea).
 */
export const MOVE_STALE_MS = 2 * 3_600_000 + 10 * 60_000;

/** A qué paso vuelve una cita cuyo cambio no se hizo. */
export function stepBeforeMove(c: Charge): FlowStep {
  if (c.status !== "verified") return "offer";
  return c.flow?.confirmed === "reschedule" ? "remind" : "paid";
}

/**
 * Worker: saca de `moving` las citas cuyo «Mover cita» venció o se rechazó (o
 * que nunca tuvieron plan) y le dice al paciente que el cambio no se hizo y
 * qué puede hacer. Un plan aprobado no se toca: lo ejecuta `runQueuedPlan` o
 * el «Sí». Devuelve cuántas soltó.
 */
export async function releaseStaleMoves(
  d: Pick<
    PatientFlowDeps,
    | "store"
    | "send"
    | "clinic"
    | "simulated"
    | "now"
    | "alert"
    | "window"
    | "skipped"
  > & { plans?: Pick<AssistantStore, "listPlans"> },
): Promise<number> {
  const now = d.now();
  let released = 0;
  for (const c of await d.store.movingFlows(now)) {
    if (c.flow?.step !== "moving") continue;
    const since = Date.parse(c.flow.updatedAt);
    const plan = d.plans
      ? (
          await d.plans
            .listPlans(c.operatorId, { limit: 50 }, now)
            .catch(() => null)
        )?.find(
          (p) =>
            p.source === "patient" &&
            Date.parse(p.createdAt) >= since - 60_000 &&
            p.steps.some((s) => s.kind === "move" && s.chargeId === c.id),
        )
      : undefined;
    if (plan === null) continue;
    if (plan) {
      // Aprobado: el cambio lo hace quien ejecuta el plan.
      if (plan.approved.length > 0) continue;
      const open =
        !plan.rejectedAt &&
        !plan.supersededAt &&
        Date.parse(plan.expiresAt) > now.getTime() &&
        plan.pending.length > 0;
      if (open) continue;
    } else if (!(now.getTime() - since >= MOVE_STALE_MS)) continue;
    const back = stepBeforeMove(c);
    if (!(await d.store.advanceFlow(c.id, "moving", { step: back }, now)))
      continue;
    released++;
    await d.alert?.(c, "move_released").catch(() => undefined);
    if (d.simulated) continue;
    // Solo mensaje libre: con la ventana cerrada no se intenta (el aviso
    // `move_released` ya le llegó a la operadora).
    if ((await patientChannel(d, c.patient.phone)).kind === "none") {
      d.skipped?.("move_released");
      continue;
    }
    const next: Charge = {
      ...c,
      flow: { ...c.flow, step: back, updatedAt: now.toISOString() },
    };
    const prompt = promptFor(back, next, await d.clinic(c));
    await d.send
      .send(c.patient.phone, {
        text: `No se hizo el cambio de tu cita: ${
          plan?.rejectedAt
            ? "no se pudo confirmar"
            : "no se alcanzó a confirmar"
        }. Sigue el *${patientWhen(c.appointmentAt)}*.\n\n${prompt.text}`,
        ...(prompt.buttons ? { buttons: prompt.buttons } : {}),
      })
      .catch(() => undefined);
  }
  return released;
}

/** Hasta `count` horarios libres en horario de consultorio a partir de mañana. */
export function freeSlots(
  busy: { start: string; end: string }[],
  from: Date,
  options: { count?: number; minutes?: number; days?: number } = {},
): string[] {
  const count = options.count ?? 3;
  const minutes = options.minutes ?? SLOT_MINUTES;
  const days = options.days ?? 5;
  const taken = busy
    .map((b) => [Date.parse(b.start), Date.parse(b.end)] as const)
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e));
  const result: string[] = [];
  // Hora del centro de México (UTC-6, sin horario de verano desde 2022).
  const offset = -6 * 3_600_000;
  const local = new Date(from.getTime() + offset);
  for (let day = 1; day <= days && result.length < count; day++) {
    const base = Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate() + day,
    );
    const weekday = new Date(base).getUTCDay();
    if (weekday === 0) continue; // domingo
    for (
      let hour = 9;
      hour + minutes / 60 <= 19 && result.length < count;
      hour++
    ) {
      const start = base + hour * 3_600_000 - offset;
      const end = start + minutes * 60_000;
      if (taken.some(([s, e]) => s < end && e > start)) continue;
      result.push(
        `${new Date(start + offset).toISOString().slice(0, 16)}-06:00`,
      );
      // Uno por día para dar opciones distintas.
      break;
    }
  }
  return result;
}
