import type { Attendance } from "@encorto/domain";
import type { ConnectionProvider } from "../ports/connection-store.js";

/** Operación de pagos ya validada a partir de un mensaje de la operadora. */
export type Operation =
  | { kind: "patient"; alias: string; phone: string; consent: boolean }
  | {
      kind: "drafts";
      entries: {
        query: string;
        amountMinor: number;
        appointmentAt: string;
        concept: string;
        /** Anticipo opcional (flujo de cita), menor que el total. */
        depositMinor?: number;
      }[];
    }
  | { kind: "approve" | "cancel" | "status" | "recheck"; ids: string[] }
  | { kind: "agenda"; day: string }
  | { kind: "history"; query: string }
  | { kind: "remind"; id: string; at: string }
  | { kind: "attendance"; id: string; value: Attendance }
  /** Cambio de horario desde un formulario; solo como paso de un plan. */
  | { kind: "move"; id: string; at: string }
  /** Mensaje de la operadora a un paciente; solo como paso de un plan. */
  | { kind: "message"; phone: string; text: string }
  | { kind: "proposal"; text: string }
  | {
      kind: "media";
      mediaId: string;
      mediaType: "audio" | "image" | "document";
      caption: string;
      /** Transcripción que Kapso adjunta a los audios; nunca se descarga el audio. */
      transcript?: string;
    }
  /** text: el «Sí» o «No» tal cual; sin plan vigente vuelve a ser conversación. */
  | { kind: "approvePlan"; items: number[] | "all"; text?: string }
  | { kind: "discardPlan"; text?: string }
  | { kind: "remember"; subject: string; fact: string }
  | { kind: "forget"; id: string }
  | { kind: "memory"; subject?: string }
  | { kind: "connect" | "disconnect"; provider: ConnectionProvider }
  /** Cita en el calendario conectado (ADR 0018); start/end ISO con zona. */
  | { kind: "event"; title: string; start: string; end: string }
  | { kind: "connections" }
  /** Entrar a la web con Google (ADR 0020): vincular, desvincular y confirmar. */
  | { kind: "googleLink" }
  | { kind: "googleUnlink" }
  /** `prompt`: id de la confirmación cuyo botón se tocó (ADR 0020). */
  | { kind: "googleAnswer"; accept: boolean; prompt?: string }
  | { kind: "help" };

/** Operaciones del asistente: planes aprobables y memoria de la operadora (ADR 0014). */
export type AssistantOperation = Extract<
  Operation,
  { kind: "approvePlan" | "discardPlan" | "remember" | "forget" | "memory" }
>;

/** Conexiones (ADR 0015 y 0018): conectar, desconectar, listar y agendar. */
export type ConnectionOperation = Extract<
  Operation,
  { kind: "connect" | "disconnect" | "connections" | "event" }
>;

/** Vinculación de Google para entrar a la web (ADR 0020). */
export type WebLoginOperation = Extract<
  Operation,
  { kind: "googleLink" | "googleUnlink" | "googleAnswer" }
>;

export const isWebLoginOperation = (
  op: Operation | undefined,
): op is WebLoginOperation =>
  op?.kind === "googleLink" ||
  op?.kind === "googleUnlink" ||
  op?.kind === "googleAnswer";

/** Duración máxima de una cita que agenda el asistente. */
export const MAX_EVENT_MS = 12 * 3_600_000;

/** Máximo de propuestas por mensaje; un día de consultorio cabe en un lote. */
export const MAX_DRAFTS = 15;
/** Máximo de pasos numerados en un plan del asistente. */
export const MAX_PLAN_STEPS = 20;

/** Largo máximo del texto de un `Mensaje` a un paciente. */
export const MAX_MESSAGE_CHARS = 250;
/** Máximo de pasos `Mensaje` por plan: nada de envíos masivos. */
export const MAX_MESSAGE_STEPS = 3;
/** Ventana de atención de WhatsApp: texto libre solo si el paciente escribió en este lapso. */
export const WHATSAPP_WINDOW_MS = 24 * 3_600_000;

/** Operación de un tipo concreto. */
export type OperationOf<K extends Operation["kind"]> = Extract<
  Operation,
  { kind: K }
>;
