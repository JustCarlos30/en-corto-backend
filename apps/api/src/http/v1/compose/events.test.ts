import { describe, expect, it } from "vitest";
import { eventPollErrorLog } from "./events.js";

describe("eventPollErrorLog", () => {
  it("una línea por motivo y por minuto, con la clase del error y sin su mensaje", () => {
    let t = 0;
    const lines: string[] = [];
    const onError = eventPollErrorLog(
      (l) => lines.push(l),
      60_000,
      () => t,
    );
    const timeout = Object.assign(
      new Error("connection to 10.0.0.1 timed out"),
      {
        name: "MongoNetworkTimeoutError",
      },
    );
    for (let i = 0; i < 30; i++) onError(timeout);
    onError(new TypeError("secreto"));
    t = 61_000;
    onError(timeout);
    expect(lines).toEqual([
      "Event poll failed: error=MongoNetworkTimeoutError",
      "Event poll failed: error=TypeError",
      "Event poll failed: error=MongoNetworkTimeoutError (+29 omitidas)",
    ]);
  });
});
