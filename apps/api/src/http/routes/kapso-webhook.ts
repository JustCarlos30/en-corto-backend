import { randomBytes } from "node:crypto";
import {
  BUSINESS_SESSION_MS,
  type OperatorMessage,
  recordTestReply,
} from "@encorto/application";
import { hashToken } from "../../business-access.js";
import { readRawBody, WEBHOOK_BODY_LIMIT } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { ApiDependencies, Clock, Route } from "../types.js";

// POST /webhooks/kapso: baja de paciente, flujo de cita, comando de operador o respuesta de prueba.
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
    }
    // OPERATOR_WHATSAPP=pointer: el WhatsApp es solo para pacientes. Lo que
    // escriba una operadora (o un número sin cita abierta) no lo atiende el
    // asistente ni abre sesión: se encola sin texto y el worker contesta una
    // sola vez, con tope, dónde está la app.
    const pointer = deps.business?.operatorWhatsApp === "pointer";
    // Número desconocido: prospecto (ADR 0017), con tope diario por número.
    if (
      message?.phone &&
      deps.business?.accounts &&
      !deps.business.hasOperator(message.operatorId)
    ) {
      const gate = await deps.business.accounts.store.touch(
        message.operatorId,
        message.phone,
        receivedAt,
      );
      if (gate === "limit") {
        reply(res, 200, { status: "limited" });
        return true;
      }
      const { phone: _, ...task } = message;
      if (pointer) {
        reply(res, 200, {
          status: await deps.business.chat.enqueue(
            pointerTask(task),
            receivedAt,
          ),
        });
        return true;
      }
      const status = await deps.business.chat.enqueue(
        {
          ...task,
          command: message.command === "entrar" ? "operacion" : message.command,
          ...(message.command === "entrar"
            ? { operation: { kind: "proposal" as const, text: "Entrar" } }
            : {}),
        },
        receivedAt,
      );
      reply(res, 200, { status });
      return true;
    }
    if (
      message &&
      deps.business &&
      deps.business.hasOperator(message.operatorId)
    ) {
      const business = deps.business;
      if (pointer) {
        const { phone: _, ...task } = message;
        reply(res, 200, {
          status: await business.chat.enqueue(pointerTask(task), receivedAt),
        });
        return true;
      }
      // «Entrar» firmado por su WhatsApp abre la sesión del chat y contesta la
      // Ayuda. Ya no hay enlace web de un uso: la web se abre con Google
      // (ADR 0020), y la Ayuda dice dónde.
      if (message.command === "entrar") {
        const sentAt = new Date(message.sentAt);
        await business.store.openSignupSession(
          message.operatorId,
          hashToken(randomBytes(32).toString("base64url")),
          sentAt,
          new Date(sentAt.getTime() + BUSINESS_SESSION_MS),
        );
        const { phone: _, ...task } = message;
        const status = await business.chat.enqueue(
          { ...task, command: "ayuda" },
          receivedAt,
        );
        reply(res, 200, { status });
        return true;
      }
      const status = await business.chat.enqueue(
        { ...message, command: message.command },
        receivedAt,
      );
      reply(res, 200, { status });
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

/**
 * Modo `pointer`: solo quién y cuándo. Sin texto, sin operación y sin
 * «Entrar»: el worker no lo interpreta, solo contesta dónde está la app.
 */
function pointerTask(
  message: Omit<OperatorMessage, "phone">,
): OperatorMessage & { command: "ayuda" } {
  return {
    operatorId: message.operatorId,
    messageKey: message.messageKey,
    sentAt: message.sentAt,
    command: "ayuda",
  };
}
