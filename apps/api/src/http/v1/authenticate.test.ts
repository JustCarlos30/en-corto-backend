import type { IncomingMessage } from "node:http";
import { memoryAppSessions } from "@encorto/application";
import { describe, expect, it } from "vitest";
import { authenticateOperator, hashAppToken } from "./authenticate.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const req = (headers: Record<string, string>) =>
  ({ headers }) as unknown as IncomingMessage;
const operators = {
  async resolve(id: string) {
    return id === "op-1" ? { businessId: "biz-1", phone: "5512345678" } : null;
  },
};
const cookie = {
  async operator(r: IncomingMessage) {
    return r.headers.cookie === "ok" ? "op-1" : null;
  },
  sameOrigin: () => true,
};

describe("authenticateOperator", () => {
  it("accepts the panel cookie and resolves the business", async () => {
    const caller = await authenticateOperator(
      req({ cookie: "ok" }),
      { appSessions: memoryAppSessions(), operators },
      cookie,
      NOW,
    );
    expect(caller).toEqual({
      kind: "operator",
      operatorId: "op-1",
      businessId: "biz-1",
      role: "operator",
      phone: "5512345678",
      via: "cookie",
    });
  });

  it("accepts a bearer and never falls back to the cookie", async () => {
    const appSessions = memoryAppSessions();
    const token = "t".repeat(43);
    await appSessions.open({
      operatorId: "op-1",
      phone: "5512345678",
      scope: "operator",
      accessHash: hashAppToken(token),
      refreshHash: "r",
      now: NOW,
      accessExpiresAt: new Date(NOW.getTime() + 60_000),
      refreshExpiresAt: new Date(NOW.getTime() + 120_000),
    });
    const deps = { appSessions, operators };
    expect(
      await authenticateOperator(
        req({ authorization: `Bearer ${token}` }),
        deps,
        cookie,
        NOW,
      ),
    ).toMatchObject({ businessId: "biz-1", via: "bearer" });
    expect(
      await authenticateOperator(
        req({ authorization: "Bearer bad", cookie: "ok" }),
        deps,
        cookie,
        NOW,
      ),
    ).toBeNull();
    // Vencido el acceso, ya no entra.
    expect(
      await authenticateOperator(
        req({ authorization: `Bearer ${token}` }),
        deps,
        cookie,
        new Date(NOW.getTime() + 61_000),
      ),
    ).toBeNull();
  });

  it("rejects operators no longer in the registry", async () => {
    const caller = await authenticateOperator(
      req({ cookie: "ok" }),
      {
        appSessions: memoryAppSessions(),
        operators: { resolve: async () => null },
      },
      cookie,
      NOW,
    );
    expect(caller).toBeNull();
  });
});
