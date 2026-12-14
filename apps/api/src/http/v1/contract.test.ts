// Contrato: cada operación de docs/api/openapi.yaml tiene handler registrado y
// cada handler registrado está en el spec, con el mismo operationId.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { V1_OPERATIONS } from "./registry.js";

const SPEC = new URL("../../../../../docs/api/openapi.yaml", import.meta.url);

/** Lee `paths:` con el formato fijo que documenta la cabecera del YAML. */
function specOperations(text: string): string[] {
  const ops: string[] = [];
  let inPaths = false;
  let path = "";
  let method = "";
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) {
      inPaths = line.startsWith("paths:");
      continue;
    }
    if (!inPaths) continue;
    const p = /^ {2}(\/\S*):\s*$/.exec(line);
    if (p?.[1]) {
      path = p[1];
      continue;
    }
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m?.[1]) {
      method = m[1].toUpperCase();
      continue;
    }
    const id = /^ {6}operationId:\s*(\S+)\s*$/.exec(line);
    if (id?.[1]) ops.push(`${method} ${path} ${id[1]}`);
  }
  return ops.sort();
}

describe("v1 contract", () => {
  const spec = specOperations(readFileSync(SPEC, "utf8"));
  const registered = V1_OPERATIONS.map(
    (op) => `${op.method} ${op.path} ${op.operationId}`,
  ).sort();

  it("reads a non-trivial spec", () => {
    expect(spec.length).toBeGreaterThan(30);
  });

  it("every OpenAPI operation has a registered handler", () => {
    expect(spec.filter((op) => !registered.includes(op))).toEqual([]);
  });

  it("every registered handler is in the OpenAPI spec", () => {
    expect(registered.filter((op) => !spec.includes(op))).toEqual([]);
  });

  it("operationIds are unique", () => {
    const ids = V1_OPERATIONS.map((op) => op.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
