import { createHash } from "node:crypto";
import type { ChatTask } from "./operator-chat.js";
import {
  type Attendance,
  type Charge,
  type PaymentGateway,
  type PaymentStore,
  moneyMinor,
} from "./payments.js";

export type Operation =
  | { kind: "patient"; alias: string; phone: string; consent: boolean }
  | {
      kind: "drafts";
      entries: {
        query: string;
        amountMinor: number;
        appointmentAt: string;
        concept: string;
      }[];
    }
  | { kind: "approve" | "cancel" | "status" | "recheck"; ids: string[] }
  | { kind: "agenda"; day: string }
  | { kind: "history"; query: string }
  | { kind: "remind"; id: string; at: string }
  | { kind: "attendance"; id: string; value: Attendance }
  | { kind: "proposal"; text: string }
  | {
      kind: "media";
      mediaId: string;
      mediaType: "audio" | "image" | "document";
      caption: string;
    }
  | { kind: "help" };

const norm = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
const ids = /^[a-f0-9]{16}$/;
/** Máximo de propuestas por mensaje; un día de consultorio cabe en un lote. */
export const MAX_DRAFTS = 15;
export function parseOperation(text: string): Operation | null {
  if (text.length > 4096) return { kind: "help" };
  const [head = "", ...rest] = text.trim().split(/\s+/);
  const command = norm(head);
  const args = rest.join(" ");
  const parts = args.split("|").map((v) => v.trim());
  if (command === "paciente") {
    const [alias, phone, consent] = parts;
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
      ] = line.split("|").map((v) => v.trim());
      return {
        query,
        amountMinor: moneyMinor(amount) ?? 0,
        appointmentAt,
        concept,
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
          entry.concept.length <= 40,
      )
      ? { kind: "drafts", entries }
      : { kind: "help" };
  }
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
function validDay(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  );
}
function validInstant(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) &&
    validDay(value.slice(0, 10)) &&
    Number.isFinite(Date.parse(value))
  );
}

export const operationsHelp =
  "Pagos: Paciente Nombre | teléfono MX de 10 dígitos | si/no (consentimiento de cobro y recordatorios). Cobrar Nombre o teléfono | importe MXN | fecha ISO con zona | concepto; separa un lote con ;. Revisa cada propuesta y escribe Aprobar ID. También: Cancelar ID, Estado ID, Agenda AAAA-MM-DD, Historial Nombre, Recordar ID | fecha ISO, Asistencia ID | asistio/falto/cancelada. Proponer texto o envía audio para preparar un borrador, nunca para aprobar. Para adjuntar CEP envía XML con pie CEP ID.";

export async function executeOperation(d: {
  operation: Operation;
  task: ChatTask;
  store: PaymentStore;
  gateway: PaymentGateway;
  allowed: () => Promise<boolean>;
  now: () => Date;
  simulated: boolean;
  interpret?: (
    operation: Extract<Operation, { kind: "proposal" | "media" }>,
    task: ChatTask,
  ) => Promise<string>;
}): Promise<string> {
  const { operation: op, store } = d;
  if (!(await d.allowed())) return "Sesión vencida. Escribe Entrar.";
  switch (op.kind) {
    case "help":
      return operationsHelp;
    case "patient":
      await store.savePatient(
        {
          phone: op.phone,
          alias: op.alias,
          consent: op.consent,
          reminders: op.consent,
        },
        d.task.operatorId,
        d.now(),
      );
      return `Paciente ${op.alias} guardado, teléfono termina ${op.phone.slice(-4)}. Consentimiento: ${op.consent ? "registrado por operadora" : "no; cobros y recordatorios bloqueados"}.`;
    case "drafts": {
      const resolved = [];
      for (const entry of op.entries) {
        const patients = await store.patients(entry.query);
        if (patients.length !== 1)
          return `No hay coincidencia única para ${entry.query}. Registra o usa el teléfono de 10 dígitos; no se crearon cobros.`;
        const patient = patients[0];
        if (!patient?.consent)
          return "Falta consentimiento del paciente. No se crearon cobros.";
        resolved.push({ ...entry, patient });
      }
      const lines = [];
      const lineIds: string[] = [];
      for (const [i, entry] of resolved.entries()) {
        if (!(await d.allowed()))
          return "Sesión vencida; revisa Agenda antes de continuar.";
        const id = createHash("sha256")
          .update(JSON.stringify(["charge", d.task.id, i]))
          .digest("hex")
          .slice(0, 16);
        const charge: Charge = {
          id,
          operatorId: d.task.operatorId,
          patient: entry.patient,
          amountMinor: entry.amountMinor,
          concept: entry.concept,
          appointmentAt: entry.appointmentAt,
          createdAt: d.now().toISOString(),
          draftExpiresAt: new Date(d.now().getTime() + 600_000).toISOString(),
          status: "draft",
          attendance: "scheduled",
        };
        await store.draft(charge);
        lineIds.push(id);
        lines.push(
          `${id}: ${entry.patient.alias}, teléfono ${entry.patient.phone}, $${(entry.amountMinor / 100).toFixed(2)} MXN, ${entry.appointmentAt}, ${entry.concept}.`,
        );
      }
      return `${d.simulated ? "SIMULACIÓN. " : ""}Propuestas (no enviadas):\n${lines.join("\n")}\nConfirma destinatario, importe y cita y, si todo es correcto, envía antes de 10 minutos:\nAprobar ${lineIds.join(", ")}\nCambios requieren nueva propuesta.`;
    }
    case "approve": {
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
    case "cancel":
      return (
        await Promise.all(
          op.ids.map(
            async (id) =>
              `${id}: ${(await store.cancel(id, d.task.operatorId)) ? "propuesta cancelada" : "no cancelado; un push enviado no se revoca aquí"}.`,
          ),
        )
      ).join("\n");
    case "recheck":
      for (const id of op.ids) {
        if (await d.allowed()) await store.recheck(id, d.now());
      }
      return "Solicité conciliar nuevamente los eventos firmados disponibles. No se creó ni repitió ningún cobro. Consulta Estado ID.";
    case "status":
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
    case "agenda": {
      const charges = await store.list({ day: op.day });
      return `${charges.filter((c) => c.status === "verified").length} de ${charges.filter((c) => c.status !== "cancelled").length} pagos verificados entre las últimas 100 citas; mostrando hasta 25 (${d.simulated ? "SIMULACIÓN" : "MXN"}).\n${
        charges
          .slice(0, 25)
          .map(
            (c) =>
              `${c.id} ${c.patient.alias} $${(c.amountMinor / 100).toFixed(2)}: ${c.status}, ${c.attendance}`,
          )
          .join("\n") || "Sin citas."
      }`;
    }
    case "history": {
      const patients = await store.patients(op.query);
      if (patients.length !== 1 || !patients[0])
        return "Paciente ambiguo o inexistente; usa teléfono.";
      const history = await store.list({ phone: patients[0].phone });
      return `${patients[0].alias}: ${history.filter((c) => c.status === "verified").length} pagos verificados, ${history.filter((c) => c.attendance === "missed").length} inasistencias registradas.\n${history
        .slice(0, 10)
        .map((c) => `${c.id} ${c.status} ${c.appointmentAt}`)
        .join("\n")}`;
    }
    case "remind":
      if (Date.parse(op.at) <= d.now().getTime())
        return "El recordatorio necesita una fecha futura con zona horaria.";
      return (await store.scheduleReminder(
        op.id,
        new Date(op.at).toISOString(),
      ))
        ? "Recordatorio programado. Solo se enviará si el cobro sigue pendiente y hay consentimiento."
        : "No se programó: cobro no pendiente o recordatorio ya existente.";
    case "attendance":
      return (await store.attendance(op.id, op.value))
        ? "Asistencia actualizada; el estado del pago no cambia."
        : "Cita no encontrada.";
    case "proposal":
    case "media":
      return d.interpret
        ? d.interpret(op, d.task)
        : "Interpretación no configurada. Usa los comandos de Ayuda.";
  }
}
