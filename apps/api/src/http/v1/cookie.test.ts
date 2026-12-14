import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { memoryAppSessions } from "@encorto/application";
import { afterEach, describe, expect, it } from "vitest";
import { V1_OPERATIONS } from "./registry.js";
import { v1Route } from "./router.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const ORIGIN = "https://panel.example";
const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

async function fixture() {
  const route = v1Route(
    {
      appSessions: memoryAppSessions(),
      operators: {
        resolve: async () => ({ businessId: "biz-1", phone: "5512345678" }),
      },
    },
    V1_OPERATIONS,
    { iso: () => NOW.toISOString(), date: () => NOW },
    {
      operator: async (req) => (req.headers.cookie === "s=ok" ? "op-1" : null),
      sameOrigin: (req) => req.headers.origin === ORIGIN,
    },
  );
  const server = createServer((req, res) => {
    void route(req, res, (req.url ?? "").split("?")[0] ?? "");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("v1 with the panel cookie", () => {
  it("allows reads and same-origin writes, rejects cross-origin writes", async () => {
    const base = await fixture();
    const read = await fetch(`${base}/v1/charges`, {
      headers: { cookie: "s=ok" },
    });
    expect(read.status).toBe(501);
    const cross = await fetch(`${base}/v1/charges/x/cancel`, {
      method: "POST",
      headers: { cookie: "s=ok", origin: "https://evil.example" },
    });
    expect(cross.status).toBe(403);
    const same = await fetch(`${base}/v1/charges/x/cancel`, {
      method: "POST",
      headers: { cookie: "s=ok", origin: ORIGIN },
    });
    expect(same.status).toBe(501);
  });
});
