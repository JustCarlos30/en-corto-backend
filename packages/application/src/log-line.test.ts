import { describe, expect, it } from "vitest";
import { errorTag, rateLimitedLog } from "./index.js";

describe("errorTag", () => {
  it("da la clase, el código y el permiso que falta, nunca el mensaje", () => {
    const denied = Object.assign(
      new Error(
        'not authorized on yacayo to execute command { insert: "operator_chat_pointers", documents: [ { phone: "5512345678" } ] }',
      ),
      { name: "MongoServerError", code: 13, codeName: "Unauthorized" },
    );
    expect(errorTag(denied)).toBe(
      "error=MongoServerError code=13 codeName=Unauthorized action=insert collection=operator_chat_pointers",
    );
    expect(errorTag(new TypeError("token abc 5512345678"))).toBe(
      "error=TypeError",
    );
    expect(
      errorTag(Object.assign(new Error("x"), { code: "ECONNREFUSED" })),
    ).toBe("error=Error code=ECONNREFUSED");
    // Códigos o nombres raros no se copian tal cual.
    expect(
      errorTag(
        Object.assign(new Error("x"), {
          name: "ana@example.com nombre",
          code: "ana@example.com",
        }),
      ),
    ).toBe("error=Error");
    expect(errorTag("texto")).toBe("error=string");
  });
});

describe("rateLimitedLog", () => {
  it("una línea por motivo y ventana; la siguiente dice cuántas omitió", () => {
    let t = 0;
    const lines: string[] = [];
    const log = rateLimitedLog(
      (l) => lines.push(l),
      60_000,
      () => t,
    );
    log("a", "falla a");
    log("a", "falla a");
    log("b", "falla b");
    t = 59_999;
    log("a", "falla a");
    t = 60_000;
    log("a", "falla a");
    expect(lines).toEqual(["falla a", "falla b", "falla a (+2 omitidas)"]);
  });
});
