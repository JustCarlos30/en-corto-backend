import {
  type ChatTask,
  type ConnectionProvider,
  DEMO_LIMIT_REPLY,
  executeOperation,
  planFromMessage,
  unconfirmedQuickReply,
} from "@encorto/application";
import type { InterpretInput, PaymentPorts } from "./ports.js";

const MISSING_INTERPRETER =
  "Falta configurar el intérprete. Usa Cobrar con datos completos.";

// Convierte el texto del chat de la app en una propuesta (nunca en una
// aprobación). Audio, fotos y archivos llegaban por WhatsApp de la operadora,
// que ya no se interpreta (D16): una operación `media` no se procesa.
export function createInterpreter(ports: PaymentPorts) {
  const { store, gateway, llm, now, simulated } = ports;
  const quickReply = async (
    text: string,
    task: ChatTask,
    allowed: () => Promise<boolean>,
  ): Promise<string | null> => {
    if (!ports.assistant) return null;
    const { alertAccounts } = ports;
    return unconfirmedQuickReply(
      {
        task,
        store,
        assistant: ports.assistant,
        allowed,
        now,
        simulated,
        ...(alertAccounts
          ? {
              settings: async (operatorId: string) =>
                (await alertAccounts.get(operatorId))?.settings ?? null,
            }
          : {}),
      },
      text,
    );
  };
  return async (
    input: InterpretInput,
    task: ChatTask,
    allowed: () => Promise<boolean>,
  ): Promise<string> => {
    if (!(await allowed()))
      return "Tu sesión terminó. Vuelve a entrar en la app.";
    if (input.kind !== "proposal")
      return "Solo puedo leer texto. Escríbeme lo que necesitas.";
    // Respuestas al aviso de citas sin confirmar (D30): deterministas, sin
    // modelo ni proveedor externo (también en preview).
    const quick = await quickReply(input.text, task, allowed).catch(() => null);
    if (quick !== null) return quick;
    // Preview nunca envía medios ni texto del paciente a una IA/proveedor externo.
    if (simulated) return "SIMULACIÓN: usa Cobrar para probar propuestas.";
    try {
      const { text } = input;
      if (!llm) return MISSING_INTERPRETER;
      // D36: cuenta en el tope de la demo: sin modelo, respuesta fija en el
      // mismo chat. El adaptador vuelve a preguntar antes de cada llamada.
      const budget = ports.demoBudget?.llm(task.operatorId);
      if (budget && !(await budget.allow())) return DEMO_LIMIT_REPLY;
      // Con asistente: plan numerado con consultas de solo lectura (ADR 0014).
      const { connections } = ports;
      if (ports.assistant)
        return await planFromMessage({
          planner: budget ? (req) => llm.plan({ ...req, budget }) : llm.plan,
          text,
          origin: "text",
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
          // Alma del equipo (D18): tono y trato al proponer; no cambia qué pasos valen.
          ...(ports.soul ? { soul: ports.soul } : {}),
          // Precio y anticipo del alta: cobrar sin preguntar el importe.
          ...(ports.business ? { business: ports.business } : {}),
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
      const proposal = budget
        ? await llm.propose(text, now(), undefined, budget)
        : await llm.propose(text, now());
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
