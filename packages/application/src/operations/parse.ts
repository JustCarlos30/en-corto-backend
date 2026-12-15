import {
  type Attendance,
  moneyMinor,
  validDay,
  validInstant,
} from "@encorto/domain";
import { CONNECTION_PROVIDERS } from "../ports/connection-store.js";
import { memoryProblem } from "./memory.js";
import {
  MAX_DRAFTS,
  MAX_EVENT_MS,
  MAX_MESSAGE_CHARS,
  MAX_PLAN_STEPS,
  type Operation,
} from "./operation.js";

const norm = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
const ids = /^[a-f0-9]{16}$/;

/**
 * Confirmaciones naturales del plan vigente, como en WhatsApp: «Sí» aprueba todo
 * y «No» lo descarta. Solo el mensaje completo cuenta; «sí, pero a Ana no» va al
 * asistente como conversación.
 */
const CONFIRM = new Set([
  "si",
  "si mandalos",
  "mandalos",
  "dale",
  "si dale",
  "si adelante",
  "adelante",
]);
const DECLINE = new Set([
  "no",
  "mejor no",
  "cancela",
  "cancelalo",
  "ahorita no",
  "no mandes nada",
]);

const WEB_LOGIN: Readonly<Record<string, Operation>> = {
  "vincular google": { kind: "googleLink" },
  "vincular mi google": { kind: "googleLink" },
  "desvincular google": { kind: "googleUnlink" },
  "desvincular mi google": { kind: "googleUnlink" },
  "si vincular": { kind: "googleAnswer", accept: true },
  "no vincular": { kind: "googleAnswer", accept: false },
};

/** null si no es un comando de pagos; help si lo es pero está mal formado. */
export function parseOperation(text: string): Operation | null {
  if (text.length > 4096) return { kind: "help" };
  const whole = norm(text)
    .replace(/[¿?¡!.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Vincular Google (ADR 0020). La respuesta a la confirmación es explícita
  // («Sí vincular»): un «Sí» suelto sigue siendo del plan del asistente.
  if (Object.hasOwn(WEB_LOGIN, whole)) return WEB_LOGIN[whole] ?? null;
  if (CONFIRM.has(whole))
    return { kind: "approvePlan", items: "all", text: text.trim() };
  if (DECLINE.has(whole)) return { kind: "discardPlan", text: text.trim() };
  const [head = "", ...rest] = text.trim().split(/\s+/);
  const command = norm(head);
  const args = rest.join(" ");
  const parts = args.split("|").map((v) => v.trim());
  if (command === "paciente") {
    // También sin barras: "Paciente Ana López 55 1234 5678 sí".
    const loose =
      parts.length === 1
        ? /^(.+?)[\s,]+((?:\d[\s-]?){10})[\s,]+(s[ií]|no)$/i.exec(args)
        : null;
    const [alias, phone, consent] = loose
      ? [loose[1]?.trim(), loose[2]?.replace(/\D/g, ""), loose[3]]
      : parts;
    return alias &&
      alias.length <= 80 &&
      /^\d{10}$/.test(phone ?? "") &&
      ["si", "no"].includes(norm(consent ?? ""))
      ? {
          kind: "patient",
          alias,
          phone: phone ?? "",
          consent: norm(consent ?? "") === "si",
        }
      : { kind: "help" };
  }
  if (command === "cobrar" || command === "cita") {
    const entries = args.split(";").map((line) => {
      const [
        query = "",
        amount = "",
        appointmentAt = "",
        concept = "Consulta",
        deposit = "",
      ] = line.split("|").map((v) => v.trim());
      // Quinto campo opcional: «anticipo 200».
      const depositMinor = deposit
        ? (moneyMinor(deposit.replace(/^anticipo\s*/i, "")) ?? -1)
        : undefined;
      return {
        query,
        amountMinor:
          moneyMinor(amount.replace(/^\$\s*|\s*(mxn|pesos?)$/gi, "")) ?? 0,
        appointmentAt,
        concept,
        ...(depositMinor !== undefined ? { depositMinor } : {}),
      };
    });
    return entries.length <= MAX_DRAFTS &&
      entries.every(
        (entry) =>
          entry.query.length > 0 &&
          entry.query.length <= 80 &&
          entry.amountMinor > 0 &&
          validInstant(entry.appointmentAt) &&
          entry.concept.length > 0 &&
          entry.concept.length <= 40 &&
          (entry.depositMinor === undefined ||
            (entry.depositMinor > 0 && entry.depositMinor < entry.amountMinor)),
      )
      ? { kind: "drafts", entries }
      : { kind: "help" };
  }
  if (command === "aprobar") {
    // Pasos de un plan del asistente: "Aprobar todo" o "Aprobar 1,3".
    if (norm(args) === "todo") return { kind: "approvePlan", items: "all" };
    const steps = args.split(/[,\s]+/).filter(Boolean);
    if (steps.length > 0 && steps.every((s) => /^\d{1,2}$/.test(s))) {
      const items = [...new Set(steps.map(Number))];
      return items.every((n) => n >= 1 && n <= MAX_PLAN_STEPS)
        ? { kind: "approvePlan", items }
        : { kind: "help" };
    }
  }
  if (command === "recuerda") {
    const [subject = "", fact = ""] = parts;
    return parts.length === 2 && memoryProblem(subject, fact) === null
      ? { kind: "remember", subject, fact }
      : { kind: "help" };
  }
  if (command === "conectar" || command === "desconectar") {
    const provider =
      CONNECTION_PROVIDERS[norm(args) as keyof typeof CONNECTION_PROVIDERS];
    return provider
      ? { kind: command === "conectar" ? "connect" : "disconnect", provider }
      : { kind: "help" };
  }
  if (command === "evento") {
    // Evento Título | inicio ISO con zona | fin ISO con zona
    const [title = "", start = "", end = ""] = parts;
    const span = Date.parse(end) - Date.parse(start);
    return parts.length === 3 &&
      title.length > 0 &&
      title.length <= 80 &&
      validInstant(start) &&
      validInstant(end) &&
      span > 0 &&
      span <= MAX_EVENT_MS
      ? { kind: "event", title, start, end }
      : { kind: "help" };
  }
  if (command === "conexiones")
    return args ? { kind: "help" } : { kind: "connections" };
  if (command === "olvida")
    return ids.test(args) ? { kind: "forget", id: args } : { kind: "help" };
  if (command === "memoria")
    return args.length === 0
      ? { kind: "memory" }
      : args.length <= 80
        ? { kind: "memory", subject: args }
        : { kind: "help" };
  if (["aprobar", "cancelar", "estado", "verificar"].includes(command)) {
    const selected = args.split(/[,\s]+/).filter(Boolean);
    const kind =
      command === "aprobar"
        ? "approve"
        : command === "cancelar"
          ? "cancel"
          : command === "verificar"
            ? "recheck"
            : "status";
    return selected.length > 0 &&
      selected.length <= 20 &&
      selected.every((id) => ids.test(id))
      ? { kind, ids: [...new Set(selected)] }
      : { kind: "help" };
  }
  if (command === "agenda")
    return validDay(args) ? { kind: "agenda", day: args } : { kind: "help" };
  if (command === "historial")
    return args.length > 0 && args.length <= 80
      ? { kind: "history", query: args }
      : { kind: "help" };
  if (command === "recordar")
    return ids.test(parts[0] ?? "") && validInstant(parts[1] ?? "")
      ? { kind: "remind", id: parts[0] ?? "", at: parts[1] ?? "" }
      : { kind: "help" };
  if (command === "mover")
    // Mover <id del cobro> | fecha ISO con zona (paso de plan; ver buildPlanSteps).
    return parts.length === 2 &&
      ids.test(parts[0] ?? "") &&
      validInstant(parts[1] ?? "")
      ? { kind: "move", id: parts[0] ?? "", at: parts[1] ?? "" }
      : { kind: "help" };
  if (command === "mensaje") {
    // Mensaje <teléfono de 10 dígitos> | texto (el texto puede llevar «|»).
    const cut = args.indexOf("|");
    const phone = args.slice(0, Math.max(0, cut)).replace(/[\s-]/g, "");
    const body = args.slice(cut + 1).trim();
    return cut > 0 &&
      /^\d{10}$/.test(phone) &&
      body.length > 0 &&
      body.length <= MAX_MESSAGE_CHARS
      ? { kind: "message", phone, text: body }
      : { kind: "help" };
  }
  if (command === "asistencia") {
    const values: Record<string, Attendance> = {
      asistio: "attended",
      falto: "missed",
      cancelada: "cancelled",
    };
    const value = values[norm(parts[1] ?? "")];
    return ids.test(parts[0] ?? "") && value
      ? { kind: "attendance", id: parts[0] ?? "", value }
      : { kind: "help" };
  }
  if (command === "proponer") return { kind: "proposal", text: args };
  return null;
}
