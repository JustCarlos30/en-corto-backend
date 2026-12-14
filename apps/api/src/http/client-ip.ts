import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

// IP del cliente para los topes por IP. Detrás del balanceador de AWS (ALB)
// `remoteAddress` es la IP del balanceador: todas las apps compartirían un
// tope. Con TRUST_PROXY_HOPS = N, la cadena es `X-Forwarded-For` + la IP del
// socket, y las N entradas de la derecha son proxies nuestros: la IP del
// cliente es la primera de derecha a izquierda que no es de confianza. Lo que
// el cliente mande a la izquierda nunca cuenta (el ALB agrega, no reemplaza).

/** IP del cliente; `hops` = proxies de confianza delante del api (0 = local). */
export function clientIp(
  req: Pick<IncomingMessage, "headers" | "socket">,
  hops: number,
): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!Number.isSafeInteger(hops) || hops <= 0) return peer;
  const header = req.headers["x-forwarded-for"];
  const forwarded = (Array.isArray(header) ? header.join(",") : (header ?? ""))
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const chain = [...forwarded, peer];
  // Menos saltos que los esperados: la cadena no pasó por el balanceador.
  if (chain.length <= hops) return peer;
  const candidate = chain[chain.length - 1 - hops] ?? peer;
  return isIP(candidate) ? candidate : peer;
}
