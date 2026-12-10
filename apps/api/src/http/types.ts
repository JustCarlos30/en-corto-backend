import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  IncomingTestReply,
  PanelStore,
  TemplateStore,
  TestMode,
  TestReplyStore,
} from "@yacayo/application";
import type { BusinessApiAccess } from "../business-access.js";

type Headers = Record<string, string | string[] | undefined>;

export interface TestReplyReceiver {
  scope: Parameters<TestReplyStore["latest"]>[0];
  decode(
    raw: Buffer,
    headers: Headers,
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
  /** Conexiones OAuth de solo lectura (ADR 0015). Requiere business. */
  connections?: {
    start(
      token: string,
      operatorId: string,
      now: Date,
    ): Promise<{ url: string; binding: string } | null>;
    complete(
      state: string,
      binding: string,
      code: string,
      now: Date,
    ): Promise<"connected" | "rejected" | "failed">;
  };
  /** Panel web de pacientes y agenda. Requiere business y sesión. */
  panel?: PanelStore;
  payments?: {
    receive(
      raw: Buffer,
      headers: Headers,
      now: Date,
    ): Promise<{ status: number; result: string }>;
    optOut?(raw: Buffer, headers: Headers, now: Date): Promise<boolean>;
  };
}

// Reloj compartido por las rutas: ISO tal cual lo inyecta la composición.
export interface Clock {
  iso: () => string;
  date: () => Date;
}

export function createClock(deps: ApiDependencies): Clock {
  const iso = () => (deps.now ?? (() => new Date().toISOString()))();
  return { iso, date: () => new Date(iso()) };
}

// Una ruta devuelve true si atendió la petición; false para seguir buscando.
export type Route = (
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
) => Promise<boolean>;
