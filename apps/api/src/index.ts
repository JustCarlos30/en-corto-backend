import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from "node:http";
import {
  type IncomingTestReply,
  type TemplateStore,
  type TestMode,
  type TestReplyStore,
  enqueueTemplateTest,
  isTemplateName,
  recordTestReply,
  templates,
} from "@yacayo/application";
import {
  accessPage,
  accessScript,
  accessStyle,
} from "./business-access-page.js";
import { type BusinessApiAccess, businessSessions } from "./business-access.js";

export type { BusinessApiAccess } from "./business-access.js";

export interface TestReplyReceiver {
  scope: Parameters<TestReplyStore["latest"]>[0];
  decode(
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ):
    | { kind: "invalid"; status: 400 | 401 }
    | { kind: "ignored" }
    | { kind: "reply"; reply: IncomingTestReply };
}

export interface ApiDependencies {
  store: TemplateStore;
  mode: TestMode;
  token?: string;
  isConnected?: () => boolean | Promise<boolean>;
  id?: () => string;
  now?: () => string;
  replyStore?: TestReplyStore;
  receiver?: TestReplyReceiver;
  business?: BusinessApiAccess;
  payments?: {
    receive(
      raw: Buffer,
      headers: Record<string, string | string[] | undefined>,
      now: Date,
    ): Promise<{ status: number; result: string }>;
    optOut?(
      raw: Buffer,
      headers: Record<string, string | string[] | undefined>,
      now: Date,
    ): Promise<boolean>;
  };
}

const BODY_LIMIT = 2048;
const WEBHOOK_BODY_LIMIT = 64 * 1024;

class HttpError extends Error {
  constructor(readonly status: number) {
    super("Request rejected");
  }
}

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function authorized(req: IncomingMessage, token: string | undefined) {
  if (!token) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(
    digest(req.headers.authorization ?? ""),
    digest(`Bearer ${token}`),
  );
}

async function readRawBody(
  req: IncomingMessage,
  limit: number,
): Promise<Buffer> {
  if (
    req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json"
  ) {
    throw new HttpError(415);
  }
  return new Promise<Buffer>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        reject(new HttpError(413));
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => reject(new HttpError(400)));
    req.on("aborted", () => reject(new HttpError(400)));
  });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const body = await readRawBody(req, BODY_LIMIT);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400);
  }
}

// Explicit allowlist: adapter metadata, recipients and provider errors stay private.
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

export function createApi(deps: ApiDependencies) {
  if (deps.mode === "live" && !deps.business) {
    throw new Error("Live API requires business configuration");
  }
  if (deps.receiver && (!deps.replyStore || (!deps.token && !deps.business))) {
    throw new Error(
      "Webhook API requires storage and authentication configuration",
    );
  }
  const sessions = deps.business
    ? businessSessions(deps.business, deps.mode)
    : null;
  const now = () => new Date((deps.now ?? (() => new Date().toISOString()))());
  const lastSignal = new Map<string, number>();
  const signal = (
    name: "business_exchange_limited" | "business_exchange_unavailable",
    at: Date,
  ) => {
    const previous = lastSignal.get(name);
    if (previous !== undefined && at.getTime() - previous < 60_000) return;
    lastSignal.set(name, at.getTime());
    console.warn(name);
  };
  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        const status = error instanceof HttpError ? error.status : 503;
        reply(res, status, {
          error: status === 503 ? "Service unavailable" : "Request rejected",
        });
      } else {
        res.end();
      }
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 32;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (req.method === "POST" && path === "/webhooks/pey" && deps.payments) {
      const raw = await readRawBody(req, WEBHOOK_BODY_LIMIT);
      const result = await deps.payments.receive(raw, req.headers, now());
      reply(res, result.status, { status: result.result });
      return;
    }
    if (deps.business && sessions) {
      if (
        req.method === "GET" &&
        ["/acceso", "/acceso.js", "/acceso.css"].includes(path)
      ) {
        const html = path === "/acceso";
        res.writeHead(200, {
          "content-type": html
            ? "text/html; charset=utf-8"
            : path.endsWith(".js")
              ? "text/javascript; charset=utf-8"
              : "text/css; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "content-security-policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        });
        res.end(
          html
            ? accessPage(deps.business.chatPhone)
            : path.endsWith(".js")
              ? accessScript
              : accessStyle,
        );
        return;
      }
      if (
        req.method === "POST" &&
        ["/auth/exchange", "/auth/logout"].includes(path) &&
        !sessions.sameOrigin(req)
      ) {
        throw new HttpError(403);
      }
      if (req.method === "POST" && path === "/auth/exchange") {
        const body = await readBody(req);
        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          Object.keys(body).length !== 1 ||
          !Object.hasOwn(body, "token")
        )
          throw new HttpError(400);
        const token = (body as Record<string, unknown>).token;
        if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
          throw new HttpError(400);
        const receivedAt = now();
        let cookie: string | null;
        try {
          const retry = await deps.business.reserveExchange(
            req.socket.remoteAddress,
            receivedAt,
          );
          if (!Number.isSafeInteger(retry) || retry < 0) throw new Error();
          if (retry > 0) {
            signal("business_exchange_limited", receivedAt);
            res.setHeader("retry-after", String(retry));
            reply(res, 429, { error: "Request rejected" });
            return;
          }
          cookie = await sessions.exchange(token, receivedAt);
        } catch {
          signal("business_exchange_unavailable", receivedAt);
          throw new HttpError(503);
        }
        if (!cookie) throw new HttpError(401);
        res.setHeader("set-cookie", cookie);
        reply(res, 200, {
          businessId: deps.business.businessId,
          role: "operator",
        });
        return;
      }
      if (
        (req.method === "GET" && path === "/auth/me") ||
        (req.method === "POST" && path === "/auth/logout")
      ) {
        if (!(await sessions.operator(req, now()))) throw new HttpError(401);
        if (path === "/auth/logout") {
          res.setHeader("set-cookie", await sessions.logout(req));
          reply(res, 200, { status: "logged_out" });
        } else
          reply(res, 200, {
            businessId: deps.business.businessId,
            role: "operator",
          });
        return;
      }
    }
    if (req.method === "GET" && path === "/health") {
      const connected = (await deps.isConnected?.()) ?? true;
      reply(res, connected ? 200 : 503, {
        status: connected ? "ok" : "unavailable",
      });
      return;
    }
    const laboratory = deps.mode === "preview" && !deps.business;
    if (laboratory && req.method === "GET" && path === "/templates") {
      reply(res, 200, {
        templates: Object.entries(templates).map(([template, preview]) => ({
          template,
          preview,
        })),
      });
      return;
    }
    if ((deps.receiver && deps.replyStore) || deps.business) {
      if (req.method === "POST" && path === "/webhooks/kapso") {
        const raw = await readRawBody(req, WEBHOOK_BODY_LIMIT);
        const receivedAt = now();
        if (await deps.payments?.optOut?.(raw, req.headers, receivedAt)) {
          reply(res, 200, { status: "opted_out" });
          return;
        }
        const message = deps.business?.decodeOperator(
          raw,
          req.headers,
          receivedAt,
        );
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
          return;
        }
        if (!deps.receiver || !deps.replyStore) {
          if (!deps.business?.validDelivery?.(raw, req.headers))
            throw new HttpError(401);
          reply(res, 200, { status: "ignored" });
          return;
        }
        const decoded = deps.receiver.decode(raw, req.headers);
        if (decoded.kind === "invalid") throw new HttpError(decoded.status);
        const status =
          decoded.kind === "ignored"
            ? "ignored"
            : await recordTestReply(
                deps.replyStore,
                decoded.reply,
                (deps.now ?? (() => new Date().toISOString()))(),
              );
        reply(res, 200, { status });
        return;
      }
      if (
        laboratory &&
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
        return;
      }
    }
    if (
      laboratory &&
      (path === "/template-tests" || path.startsWith("/template-tests/"))
    ) {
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
          (deps.now ?? (() => new Date().toISOString()))(),
        );
        reply(res, 202, publicJob(job));
        return;
      }
      if (req.method === "GET" && /^\/template-tests\/[^/]+$/.test(path)) {
        const id = path.slice("/template-tests/".length);
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(404);
        const job = await deps.store.get(id);
        if (!job || job.mode !== deps.mode) throw new HttpError(404);
        reply(res, 200, publicJob(job));
        return;
      }
    }
    throw new HttpError(404);
  }
  return server;
}
