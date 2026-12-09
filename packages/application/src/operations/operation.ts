import type { Attendance } from "@yacayo/domain";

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
      /** Transcripción que Kapso adjunta a los audios; nunca se descarga el audio. */
      transcript?: string;
    }
  | { kind: "help" };

/** Máximo de propuestas por mensaje; un día de consultorio cabe en un lote. */
export const MAX_DRAFTS = 15;

/** Operación de un tipo concreto. */
export type OperationOf<K extends Operation["kind"]> = Extract<
  Operation,
  { kind: K }
>;
