import { randomBytes } from "node:crypto";
import { BUSINESS_SESSION_MS, recordTestReply } from "@yacayo/application";
import { hashToken } from "../../business-access.js";
import { WEBHOOK_BODY_LIMIT, readRawBody } from "../body.js";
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
      const { command } = message;
      const business = deps.business;
      // Cuenta nueva: su chat no usa el enlace web; el «Entrar» firmado por su
      // WhatsApp abre la sesión del chat y le contesta la ayuda (ADR 0017).
      if (
        command === "entrar" &&
        business.accounts &&
        business.hasWebOperator &&
        !business.hasWebOperator(message.operatorId)
      ) {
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
      if (command === "entrar") {
        await deps.business.store.queueLogin(
          message.operatorId,
          message.messageKey,
          receivedAt,
        );
        reply(res, 200, { status: "login_requested" });
      } else {
        const status = await deps.business.chat.enqueue(
          { ...message, command },
          receivedAt,
        );
        reply(res, 200, { status });
      }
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
