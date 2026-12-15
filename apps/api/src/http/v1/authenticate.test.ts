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
const token = "t".repeat(43);

async function sessions() {
  const appSessions = memoryAppSessions();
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
  return appSessions;
}

describe("authenticateOperator", () => {
  it("accepts a bearer and resolves the business", async () => {
    const deps = { appSessions: await sessions(), operators };
    expect(
      await authenticateOperator(
        req({ authorization: `Bearer ${token}` }),
        deps,
        NOW,
      ),
    ).toMatchObject({ businessId: "biz-1", via: "bearer" });
    expect(
      await authenticateOperator(
        req({ authorization: "Bearer bad" }),
        deps,
        NOW,
      ),
    ).toBeNull();
    // Vencido el acceso, ya no entra.
    expect(
      await authenticateOperator(
        req({ authorization: `Bearer ${token}` }),
        deps,
        new Date(NOW.getTime() + 61_000),
      ),
    ).toBeNull();
  });

  it("a cookie alone never authenticates (no web session since D19)", async () => {
    const deps = { appSessions: await sessions(), operators };
    for (const cookie of [
      "__Host-yacayo-business=" + "a".repeat(43),
      "yacayo-business-preview=" + "a".repeat(43),
    ])
      expect(await authenticateOperator(req({ cookie }), deps, NOW)).toBeNull();
  });

  it("rejects operators no longer in the registry", async () => {
    const caller = await authenticateOperator(
      req({ authorization: `Bearer ${token}` }),
      {
        appSessions: await sessions(),
        operators: { resolve: async () => null },
      },
      NOW,
    );
    expect(caller).toBeNull();
  });
});
