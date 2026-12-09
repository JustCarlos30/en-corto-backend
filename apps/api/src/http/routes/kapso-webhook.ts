import { recordTestReply } from "@yacayo/application";
import { WEBHOOK_BODY_LIMIT, readRawBody } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { ApiDependencies, Clock, Route } from "../types.js";

// POST /webhooks/kapso: baja de paciente, comando de operador o respuesta de prueba.
// Cada decodificador del adaptador verifica la firma sobre el cuerpo crudo.
export function kapsoWebhookRoute(deps: ApiDependencies, clock: Clock): Route {
  return async (req, res, path) => {
    if (!((deps.receiver && deps.replyStore) || deps.business)) return false;
    if (req.method !== "POST" || path !== "/webhooks/kapso") return false;
    const raw = await readRawBody(req, WEBHOOK_BODY_LIMIT);
    const receivedAt = clock.date();
    if (await deps.payments?.optOut?.(raw, req.headers, receivedAt)) {
      reply(res, 200, { status: "opted_out" });
      return true;
    }
    const message = deps.business?.decodeOperator(raw, req.headers, receivedAt);
    if (
      message &&
      deps.business &&
      deps.business.hasOperator(message.operatorId)
    ) {
      const { command } = message;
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
