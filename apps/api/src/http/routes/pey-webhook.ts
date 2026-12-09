import { WEBHOOK_BODY_LIMIT, readRawBody } from "../body.js";
import { reply } from "../respond.js";
import type { ApiDependencies, Clock, Route } from "../types.js";

// POST /webhooks/pey: el adaptador verifica la firma sobre el cuerpo crudo.
export function peyWebhookRoute(deps: ApiDependencies, clock: Clock): Route {
  return async (req, res, path) => {
    if (req.method !== "POST" || path !== "/webhooks/pey" || !deps.payments)
      return false;
    const raw = await readRawBody(req, WEBHOOK_BODY_LIMIT);
    const result = await deps.payments.receive(raw, req.headers, clock.date());
    reply(res, result.status, { status: result.result });
    return true;
  };
}
