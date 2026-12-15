import { type OperatorMessage, recordTestReply } from "@encorto/application";
import { readRawBody, WEBHOOK_BODY_LIMIT } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { ApiDependencies, Clock, Route } from "../types.js";

// POST /webhooks/kapso: baja de paciente, flujo de cita, aviso «la app está en…»
// a la operadora o respuesta de prueba.
// Cada decodificador del adaptador verifica la firma sobre el cuerpo crudo.
export function kapsoWebhookRoute(deps: ApiDependencies, clock: Clock): Route {
  return async (req, res, path) => {
    if (!((deps.receiver && deps.replyStore) || deps.business || deps.patients))
      return false;
    if (req.method !== "POST" || path !== "/webhooks/kapso") return false;
    const raw = await readRawBody(req, WEBHOOK_BODY_LIMIT);
    const receivedAt = clock.date();
    if (await deps.payments?.optOut?.(raw, req.headers, receivedAt)) {
      reply(res, 200, { status: "opted_out" });
      return true;
    }
    const message = deps.business?.decodeOperator(raw, req.headers, receivedAt);
    // Paciente con cita abierta (flujo de cita): va a su conversación, no al
    // bot de ventas. Si el número es de una operadora que se prueba a sí misma,
    // solo se enrutan los botones del paciente y un celular de 10 dígitos.
    const patient = deps.patients?.decode(raw, req.headers, receivedAt);
    if (patient && deps.patients) {
      const owner = await deps.patients.owner(patient.phone);
      const fromOperator = deps.patients.isOperator(patient.phone);
      if (
        owner &&
        (!fromOperator ||
          patient.input.kind === "button" ||
          /^[\d\s+-]{10,16}$/.test(patient.input.text))
      ) {
        const status = await deps.patients.enqueue(
          {
            id: patient.messageKey,
            businessId: owner,
            phone: patient.phone,
            input: patient.input,
          },
          receivedAt,
        );
        reply(res, 200, { status });
        return true;
      }
      // Paciente del consultorio sin cita abierta (o una operadora que se
      // escribe a sí misma): no entra a ninguna conversación, pero su mensaje
      // abre la ventana de 24 h de WhatsApp. Solo la hora, sin texto; lo
      // demás sigue igual que antes. Una falla aquí no frena el webhook.
      await recordWindow(deps.patients, owner, patient, receivedAt);
    }
    // El WhatsApp del consultorio es solo para pacientes: la operadora trabaja
    // en la app y el dashboard (/v1). Lo que escriba una operadora (o un
    // número sin cita abierta) no lo atiende el asistente ni abre sesión: se
    // encola sin texto y el worker contesta una sola vez, con tope, dónde
    // está la app.
    const business = deps.business;
    const known = message && business?.hasOperator(message.operatorId);
    // Número desconocido: solo con cuentas propias (ADR 0017) y con tope
    // diario por número; si no, sigue como respuesta de prueba o se ignora.
    const stranger = message?.phone && !known ? business?.accounts : undefined;
    if (message && business && (known || stranger)) {
      if (stranger && message.phone) {
        const gate = await stranger.store.touch(
          message.operatorId,
          message.phone,
          receivedAt,
        );
        if (gate === "limit") {
          reply(res, 200, { status: "limited" });
          return true;
        }
      }
      // Solo quién y cuándo: ni texto, ni archivos (tampoco el XML de un CEP).
      reply(res, 200, {
        status: await business.chat.enqueue(pointerTask(message), receivedAt),
      });
      return true;
    }
    if (!deps.receiver || !deps.replyStore) {
      if (!deps.business?.validDelivery?.(raw, req.headers))
        throw new HttpError(401);
      reply(res, 200, { status: "ignored" });
      return true;
    }
    const decoded = deps.receiver.decode(raw, req.headers);
    if (decoded.kind === "invalid") throw new HttpError(decoded.status);
    const status =
      decoded.kind === "ignored"
        ? "ignored"
        : await recordTestReply(deps.replyStore, decoded.reply, clock.iso());
    reply(res, 200, { status });
    return true;
  };
}

async function recordWindow(
  patients: NonNullable<ApiDependencies["patients"]>,
  owner: string | undefined,
  patient: { phone: string; messageKey: string },
  receivedAt: Date,
): Promise<void> {
  if (!patients.recordInbound) return;
  try {
    const businessId = owner ?? (await patients.known?.(patient.phone));
    if (!businessId) return;
    await patients.recordInbound(
      { id: patient.messageKey, businessId, phone: patient.phone },
      receivedAt,
    );
  } catch {
    // Sin registro la ventana cuenta como cerrada: nunca se adivina abierta.
  }
}

/**
 * Solo quién y cuándo. Sin texto, sin operación y sin «Entrar»: el worker no
 * lo interpreta, solo contesta dónde está la app.
 */
function pointerTask(
  message: OperatorMessage,
): OperatorMessage & { command: "ayuda" } {
  return {
    operatorId: message.operatorId,
    messageKey: message.messageKey,
    sentAt: message.sentAt,
    command: "ayuda",
  };
}
