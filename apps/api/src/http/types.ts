import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ConnectionProvider,
  GoogleLoginResult,
  IncomingTestReply,
  PanelConnection,
  PanelMemoryStore,
  PanelStore,
  PatientInput,
  TemplateStore,
  TestMode,
  TestReplyStore,
} from "@encorto/application";
import type { BusinessApiAccess } from "../business-access.js";
import type { V1Dependencies } from "./v1/types.js";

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
  /**
   * Proxies de confianza delante del api (TRUST_PROXY_HOPS): 0 en local, 2
   * en producción (CloudFront + ALB). Define la IP del cliente para los topes.
   */
  trustProxyHops?: number;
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
    /**
     * Regreso de una solicitud con bearer (D8): guarda el código sellado y
     * devuelve la vuelta fija (URL) con `state` + `ticket`. null = el `state`
     * no es de ninguna solicitud vigente. `code` null = Google regresó con
     * error.
     */
    capture(
      state: string,
      code: string | null,
      now: Date,
    ): Promise<string | null>;
  };
  /**
   * Entrar con Google (ADR 0020, D19): login del dashboard (/app/) y de la
   * app móvil; el callback entrega un código de canje para
   * `POST /v1/auth/google/exchange`. Requiere business.
   */
  webLogin?: {
    start(
      now: Date,
      client?: { client: "app"; challenge: string },
    ): Promise<{ url: string; binding: string }>;
    complete(
      state: string,
      binding: string,
      code: string,
      now: Date,
    ): Promise<GoogleLoginResult>;
    /** Operadora que hoy tiene vinculada esa identidad de Google, o null. */
    owner(sub: string): Promise<string | null>;
  };
  payments?: {
    receive(
      raw: Buffer,
      headers: Headers,
      now: Date,
    ): Promise<{ status: number; result: string }>;
    optOut?(raw: Buffer, headers: Headers, now: Date): Promise<boolean>;
  };
  /**
   * API pública v1 para la app y el dashboard (docs/api/openapi.yaml). Sin
   * esto, /v1 no se monta. Solo bearer (D19).
   */
  v1?: V1Dependencies;
  /**
   * API_V1=on pero la composición de /v1 falló al arrancar (p. ej. permisos de
   * Mongo en sus colecciones): /v1 responde 503 en vez de tumbar el api.
   */
  v1Unavailable?: boolean;
  /** Flujo de cita: mensajes de pacientes con una cita abierta. */
  patients?: {
    decode(
      raw: Buffer,
      headers: Headers,
      now: Date,
    ): {
      phone: string;
      messageKey: string;
      input: PatientInput;
      /** `wamid…` para el acuse de leído que manda el worker (D28). */
      waMessageId?: string;
    } | null;
    /** Consultorio con cita abierta para ese teléfono (10 dígitos). */
    owner(phone: string): Promise<string | undefined>;
    enqueue(
      message: {
        id: string;
        businessId: string;
        phone: string;
        input: PatientInput;
        waMessageId?: string;
      },
      now: Date,
    ): Promise<"queued" | "duplicate">;
    /**
     * Consultorio donde ese teléfono está dado de alta como paciente (con o
     * sin permiso), aunque no tenga una cita abierta. Opcional.
     */
    known?(phone: string): Promise<string | undefined>;
    /**
     * Solo la hora del mensaje entrante (sin texto): abre la ventana de 24 h
     * de WhatsApp con ese paciente. Nadie le contesta por esto. Opcional.
     */
    /**
     * Estado `failed`/`not_sent` de un mensaje que mandó nuestro número
     * (Meta lo rechazó después de aceptarlo): se deja una línea de log sin
     * datos personales y se contesta 200. null si no es uno de esos eventos.
     * Opcional.
     */
    deliveryFailure?(
      raw: Buffer,
      headers: Headers,
    ): { key: string; line: string } | null;
    /** Log de diagnóstico con tope por `key` (por omisión, console.error). */
    log?(key: string, line: string): void;
    recordInbound?(
      message: {
        id: string;
        businessId: string;
        phone: string;
        waMessageId?: string;
      },
      now: Date,
    ): Promise<"recorded" | "duplicate">;
  };
}

/**
 * Conexiones (MCP) del consultorio de una sesión: listar y desconectar
 * (solo encola; el worker revoca porque es el único que descifra el token).
 * Conectar es `createAppConnections` (D8).
 */
export type SessionConnections = {
  list(): Promise<PanelConnection[]>;
  disconnect(
    provider: ConnectionProvider,
    operatorId: string,
    now: Date,
  ): Promise<"closing" | "none">;
};

/** Lo que ve una operadora: solo los datos de su consultorio. */
export type PanelTenant = {
  store: PanelStore;
  connections?: SessionConnections;
  memory?: PanelMemoryStore;
};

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
