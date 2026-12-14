import { describe, expect, it } from "vitest";
import { clientIp } from "./client-ip.js";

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
});
