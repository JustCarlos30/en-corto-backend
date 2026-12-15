import { describe, expect, it, vi } from "vitest";
import {
  clientIp,
  proxyFallbackWarning,
  warnAtMostEvery,
} from "./client-ip.js";

const req = (remoteAddress: string, xff?: string | string[]) => ({
  socket: { remoteAddress } as never,
  headers: xff === undefined ? {} : { "x-forwarded-for": xff },
});

describe("IP del cliente detrás del balanceador", () => {
  it("sin proxies de confianza usa el socket e ignora X-Forwarded-For", () => {
    expect(clientIp(req("10.0.0.5", "1.2.3.4"), 0)).toBe("10.0.0.5");
  });

  it("con el ALB (1 salto) toma la entrada que agregó el balanceador", () => {
    expect(clientIp(req("10.0.0.5", "203.0.113.7"), 1)).toBe("203.0.113.7");
  });

  it("lo que el cliente inventa a la izquierda no cuenta", () => {
    expect(clientIp(req("10.0.0.5", "6.6.6.6, 203.0.113.7"), 1)).toBe(
      "203.0.113.7",
    );
    expect(clientIp(req("10.0.0.5", ["6.6.6.6", "203.0.113.7"]), 1)).toBe(
      "203.0.113.7",
    );
  });

  it("dos saltos de confianza (CDN + ALB)", () => {
    expect(clientIp(req("10.0.0.5", "203.0.113.7, 198.51.100.2"), 2)).toBe(
      "203.0.113.7",
    );
  });

  it("sin cabecera, con menos saltos o basura: el socket", () => {
    expect(clientIp(req("10.0.0.5"), 1)).toBe("10.0.0.5");
    expect(clientIp(req("10.0.0.5", "no-es-ip"), 1)).toBe("10.0.0.5");
    expect(clientIp(req("10.0.0.5", "203.0.113.7"), 3)).toBe("10.0.0.5");
  });

  it("CloudFront + ALB con TRUST_PROXY_HOPS=1 tomaría la IP del edge de CloudFront", () => {
    // Por eso en producción el valor es 2 (DECISIONS.md D3).
    const viaCdn = req("10.0.0.5", "203.0.113.7, 198.51.100.2");
    expect(clientIp(viaCdn, 1)).toBe("198.51.100.2");
    expect(clientIp(viaCdn, 2)).toBe("203.0.113.7");
  });

  it("si cae al socket con saltos configurados lo avisa; sin saltos no", () => {
    const onFallback = vi.fn();
    expect(clientIp(req("10.0.0.5", "203.0.113.7"), 2, onFallback)).toBe(
      "10.0.0.5",
    );
    expect(onFallback).toHaveBeenCalledWith(1);
    clientIp(req("10.0.0.5", "no-es-ip, 198.51.100.2"), 2, onFallback);
    expect(onFallback).toHaveBeenCalledTimes(2);
    clientIp(req("10.0.0.5", "203.0.113.7, 198.51.100.2"), 2, onFallback);
    clientIp(req("10.0.0.5"), 0, onFallback);
    expect(onFallback).toHaveBeenCalledTimes(2);
  });
});

describe("avisos de TRUST_PROXY_HOPS", () => {
  it("una línea clara, a lo más una vez por intervalo y sin IPs", () => {
    const log = vi.fn();
    const warn = proxyFallbackWarning(5, log);
    warn(1);
    warn(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toMatch(
      /^TRUST_PROXY_HOPS=5, pero la petición trae 1 entrada\(s\) en X-Forwarded-For.*CloudFront \+ ALB el valor es 2\.$/,
    );
    warnAtMostEvery("k", "a", log, 1_000, 60_000);
    warnAtMostEvery("k", "b", log, 30_000, 60_000);
    warnAtMostEvery("k", "c", log, 61_001, 60_000);
    expect(log.mock.calls.slice(1).map((c) => c[0])).toEqual(["a", "c"]);
  });
});
