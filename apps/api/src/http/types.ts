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
    /**
     * Regreso sin cookie de una solicitud con bearer (D8): guarda el código
     * sellado y devuelve la vuelta fija (URL) con `state` + `ticket`. null =
     * el `state` no es de esas solicitudes (sigue el flujo con cookie).
     * `code` null = Google regresó con error.
     */
    capture?(
      state: string,
      code: string | null,
      now: Date,
    ): Promise<string | null>;
  };
  /** Panel web de pacientes y agenda. Requiere business y sesión. */
  panel?: PanelStore;
  /**
   * Pestaña Conexiones del panel (ADR 0018, sección Panel). Conecta con la
   * sesión web, sin enlace de WhatsApp; desconectar solo encola: el worker
   * revoca porque es el único que descifra el token. Requiere panel.
   */
  panelConnections?: {
    list(): Promise<PanelConnection[]>;
    connect(
      provider: ConnectionProvider,
      operatorId: string,
      now: Date,
    ): Promise<{ url: string; binding: string } | "connected" | null>;
    disconnect(
      provider: ConnectionProvider,
      operatorId: string,
      now: Date,
    ): Promise<"closing" | "none">;
  };
  /** Memoria del negocio en el panel: ver y olvidar. Requiere panel. */
  memory?: PanelMemoryStore;
  /**
   * Stores del panel según quién tiene la sesión (ADR 0020): una cuenta
   * propia usa los de su consultorio; una operadora fija, los de la
   * plataforma (`panel`, `panelConnections`, `memory`). null = sin acceso.
   * Sin esto, todas las sesiones usan los de la plataforma.
   */
  panelTenant?: (operatorId: string) => Promise<PanelTenant | null>;
  /** Entrar con Google (ADR 0020). Requiere panel. */
  webLogin?: {
    start(
      token: string | undefined,
      now: Date,
    ): Promise<{ url: string; binding: string } | null>;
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
   * esto, /v1 no se monta. Con `business`, también acepta la cookie del panel.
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
    ): { phone: string; messageKey: string; input: PatientInput } | null;
    /** Consultorio con cita abierta para ese teléfono (10 dígitos). */
    owner(phone: string): Promise<string | undefined>;
    /** ¿Ese teléfono es de una operadora? Entonces solo se enrutan sus botones. */
    isOperator(phone: string): boolean;
    enqueue(
      message: {
        id: string;
        businessId: string;
        phone: string;
        input: PatientInput;
      },
      now: Date,
    ): Promise<"queued" | "duplicate">;
  };
}

/** Lo que ve en el panel una operadora: solo los datos de su consultorio. */
export type PanelTenant = {
  store: PanelStore;
  connections?: NonNullable<ApiDependencies["panelConnections"]>;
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
