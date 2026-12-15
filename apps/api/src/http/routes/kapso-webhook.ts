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
    // Meta rechazó algo que mandamos (p. ej. el QR, 131053): nunca es un
    // mensaje entrante. Una línea de log y 200 para que Kapso no reintente.
    const failure = deps.patients?.deliveryFailure?.(raw, req.headers);
    if (failure) {
      const log = deps.patients?.log ?? ((_key, line) => console.error(line));
      log(failure.key, failure.line);
      reply(res, 200, { status: "ignored" });
      return true;
    }
    const message = deps.business?.decodeOperator(raw, req.headers, receivedAt);
    // Paciente con cita abierta (flujo de cita, incluida una invitación por
    // entregar): va a su conversación. Gana aunque el número también sea de
    // una operadora (quien se prueba a sí misma como cliente, D24): todo lo
    // que escriba (botones, texto, dígitos) es del cliente y no recibe el
    // aviso de dónde está la app. Sin cita abierta, operadora como siempre.
    const patient = deps.patients?.decode(raw, req.headers, receivedAt);
    if (patient && deps.patients) {
      const owner = await deps.patients.owner(patient.phone);
      if (owner) {
        const status = await deps.patients.enqueue(
          {
            id: patient.messageKey,
            businessId: owner,
            phone: patient.phone,
            input: patient.input,
            // El worker lo marca como leído al atenderlo (D28).
            ...(patient.waMessageId
              ? { waMessageId: patient.waMessageId }
              : {}),
          },
          receivedAt,
        );
        reply(res, 200, { status });
        return true;
      }
      // Paciente del consultorio sin cita abierta (o una operadora sin cita
      // abierta como cliente): no entra a ninguna conversación, pero su mensaje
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
  patient: { phone: string; messageKey: string; waMessageId?: string },
  receivedAt: Date,
): Promise<void> {
  if (!patients.recordInbound) return;
  try {
    const businessId = owner ?? (await patients.known?.(patient.phone));
    if (!businessId) return;
    await patients.recordInbound(
      {
        id: patient.messageKey,
        businessId,
        phone: patient.phone,
        // Solo leído, sin «escribiendo…» (D28): lo manda el worker.
        ...(patient.waMessageId ? { waMessageId: patient.waMessageId } : {}),
      },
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
