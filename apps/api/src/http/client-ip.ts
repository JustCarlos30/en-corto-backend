import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

// IP del cliente para los topes por IP. Detrás del balanceador de AWS (ALB)
// `remoteAddress` es la IP del balanceador: todas las apps compartirían un
// tope. Con TRUST_PROXY_HOPS = N, la cadena es `X-Forwarded-For` + la IP del
// socket, y las N entradas de la derecha son proxies nuestros: la IP del
// cliente es la primera de derecha a izquierda que no es de confianza. Lo que
// el cliente mande a la izquierda nunca cuenta (el ALB agrega, no reemplaza).

/** Entradas de `X-Forwarded-For` (sin vacías). */
export function forwardedFor(req: Pick<IncomingMessage, "headers">): string[] {
  const header = req.headers["x-forwarded-for"];
  return (Array.isArray(header) ? header.join(",") : (header ?? ""))
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * IP del cliente; `hops` = proxies de confianza delante del api (0 = local).
 * Con `hops` > 0, si la cadena no alcanza o la entrada no es una IP se usa el
 * socket (el balanceador) y se llama a `onFallback`: con un TRUST_PROXY_HOPS
 * equivocado todos compartirían un solo tope por IP, y eso debe verse en el log.
 */
export function clientIp(
  req: Pick<IncomingMessage, "headers" | "socket">,
  hops: number,
  onFallback?: (forwarded: number) => void,
): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!Number.isSafeInteger(hops) || hops <= 0) return peer;
  const forwarded = forwardedFor(req);
  const chain = [...forwarded, peer];
  // Menos saltos que los esperados: la cadena no pasó por el balanceador.
  const candidate =
    chain.length > hops ? chain[chain.length - 1 - hops] : undefined;
  if (candidate && isIP(candidate)) return candidate;
  onFallback?.(forwarded.length);
  return peer;
}

const lastWarning = new Map<string, number>();

/**
 * Línea de log a lo más una vez cada `intervalMs` por llave: avisa sin llenar
 * el log cuando todas las peticiones caen en el mismo caso.
 */
export function warnAtMostEvery(
  key: string,
  line: string,
  log: (line: string) => void = (l) => console.warn(l),
  now = Date.now(),
  intervalMs = 600_000,
): void {
  const last = lastWarning.get(key);
  if (last !== undefined && now - last < intervalMs) return;
  lastWarning.set(key, now);
  log(line);
}

/** Aviso de TRUST_PROXY_HOPS que no corresponde con la cadena recibida. */
export const proxyFallbackWarning =
  (hops: number, log?: (line: string) => void) => (forwarded: number) =>
    warnAtMostEvery(
      `proxy:${hops}:${forwarded}`,
      `TRUST_PROXY_HOPS=${hops}, pero la petición trae ${forwarded} entrada(s) en X-Forwarded-For: los topes por IP usan la IP del balanceador y todos comparten el mismo tope (otp.ip: 20/h). Detrás de CloudFront + ALB el valor es 2.`,
      log,
    );
