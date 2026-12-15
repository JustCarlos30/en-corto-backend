import {
  type ChatTask,
  type ConnectionProvider,
  executeOperation,
  planFromMessage,
} from "@encorto/application";
import { attachCepEvidence } from "./cep-evidence.js";
import type { InterpretInput, PaymentPorts } from "./ports.js";

const MISSING_TRANSCRIPT =
  "No recibí la transcripción del audio. Escríbelo o usa Cobrar con datos completos.";
const MISSING_INTERPRETER =
  "Falta configurar el intérprete. Usa Cobrar con datos completos.";

// Convierte texto, audio, imagen o CEP en una propuesta (nunca en una aprobación).
export function createInterpreter(ports: PaymentPorts) {
  const { store, gateway, llm, now, simulated } = ports;
  return async (
    input: InterpretInput,
    task: ChatTask,
    allowed: () => Promise<boolean>,
  ): Promise<string> => {
    if (!(await allowed())) return "Sesión vencida. Escribe Entrar.";
    // Preview nunca envía medios ni texto del paciente a una IA/proveedor externo.
    if (simulated)
      return "SIMULACIÓN: usa Cobrar para probar propuestas. Audio, imágenes y CEP externos se habilitan en live.";
    try {
      let text = input.kind === "proposal" ? input.text : input.caption;
      let image: { data: Buffer; mime: string } | undefined;
      if (input.kind === "media" && input.mediaType === "audio") {
        // El audio no sale de Kapso: se usa la transcripción que ya envía.
        if (!input.transcript) return MISSING_TRANSCRIPT;
        text = input.transcript;
      } else if (input.kind === "media") {
        const media = await ports.download(input.mediaId, input.mediaType);
        if (input.mediaType === "document")
          return await attachCepEvidence(ports, input.caption, media, allowed);
        image = media;
      }
      if (!llm) return MISSING_INTERPRETER;
      // Con asistente: plan numerado con consultas de solo lectura (ADR 0014).
      const { connections, linkGoogle } = ports;
      if (ports.assistant)
        return await planFromMessage({
          planner: llm.plan,
          text,
          ...(image ? { image } : {}),
          // Medios pueden venir de un paciente: nunca se vuelven memoria.
          origin: input.kind === "proposal" ? "text" : "media",
          ...(ports.connections ? { sources: ports.connections.sources } : {}),
          ...(ports.connections?.calendar
            ? { calendar: ports.connections.calendar }
            : {}),
          ...(connections
            ? {
                connect: (provider: ConnectionProvider) =>
                  connections.handle(
                    { kind: "connect", provider },
                    task,
                    allowed,
                  ),
              }
            : {}),
          ...(linkGoogle ? { linkGoogle: () => linkGoogle(task) } : {}),
          // Alma del equipo (D18): tono y trato al proponer; no cambia qué pasos valen.
          ...(ports.soul ? { soul: ports.soul } : {}),
          // `Mensaje` del asistente (D17): solo si el worker puede mandarlo
          // (flujo de cita con remitente) y medir la ventana de 24 h.
          ...(ports.patients && ports.patientWindow
            ? { messages: ports.patientWindow }
            : {}),
          task,
          store,
          assistant: ports.assistant,
          gateway,
          allowed,
          now,
          simulated,
        });
      const proposal = await llm.propose(text, now(), image);
      if (!proposal)
        return "No preparé cobros. Si es una captura de transferencia: no cuenta como pago verificado; solo PEY o un CEP de Banxico lo confirman. Para cobrar envía Cobrar Nombre | importe | fecha ISO con zona | concepto.";
      // Sin await a propósito: un fallo aquí se propaga, no se disfraza de error de archivo.
      return executeOperation({
        operation: proposal,
        task,
        store,
        gateway,
        allowed,
        now,
        simulated,
      });
    } catch {
      return "No pude interpretar o validar el archivo. Usa los comandos de Ayuda; no se envió ningún cobro.";
    }
  };
}
