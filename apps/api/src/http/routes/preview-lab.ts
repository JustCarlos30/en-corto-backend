import { randomUUID } from "node:crypto";
import {
  enqueueTemplateTest,
  isTemplateName,
  templates,
} from "@encorto/application";
import { authorized } from "../bearer.js";
import { readBody } from "../body.js";
import { HttpError, reply } from "../respond.js";
import type { ApiDependencies, Clock, Route } from "../types.js";

// Lista explícita: metadatos del adaptador, destinatarios y errores del proveedor no salen.
function publicJob(job: unknown) {
  const source = job as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of [
    "id",
    "template",
    "mode",
    "status",
    "preview",
    "createdAt",
    "updatedAt",
  ]) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  return result;
}

// Laboratorio preview sin empresa: plantillas, pruebas y última respuesta.
export function previewLabRoute(deps: ApiDependencies, clock: Clock): Route {
  return async (req, res, path) => {
    if (deps.mode !== "preview" || deps.business) return false;
    if (req.method === "GET" && path === "/templates") {
      reply(res, 200, {
        templates: Object.entries(templates).map(([template, preview]) => ({
          template,
          preview,
        })),
      });
      return true;
    }
    if (
      req.method === "GET" &&
      path === "/test-chat/replies/latest" &&
      deps.receiver &&
      deps.replyStore
    ) {
      if (!authorized(req, deps.token)) throw new HttpError(401);
      const latest = await deps.replyStore.latest(deps.receiver.scope);
      reply(res, 200, {
        reply: latest
          ? {
              choice: latest.choice,
              sentAt: latest.sentAt,
              receivedAt: latest.receivedAt,
            }
          : null,
      });
      return true;
    }
    if (req.method === "POST" && path === "/template-tests") {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw new HttpError(400);
      const input = body as Record<string, unknown>;
      if (
        Object.keys(input).length !== 2 ||
        !Object.hasOwn(input, "template") ||
        !Object.hasOwn(input, "mode") ||
        !isTemplateName(input.template) ||
        input.mode !== deps.mode
      )
        throw new HttpError(400);
      const job = await enqueueTemplateTest(
        deps.store,
        input.template,
        deps.mode,
        (deps.id ?? randomUUID)(),
        clock.iso(),
      );
      reply(res, 202, publicJob(job));
      return true;
    }
    if (req.method === "GET" && /^\/template-tests\/[^/]+$/.test(path)) {
      const id = path.slice("/template-tests/".length);
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(404);
      const job = await deps.store.get(id);
      if (!job || job.mode !== deps.mode) throw new HttpError(404);
      reply(res, 200, publicJob(job));
      return true;
    }
    return false;
  };
}
