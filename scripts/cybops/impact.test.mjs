import assert from "node:assert/strict";
import { test } from "node:test";
import { selectImpact } from "./impact.mjs";

test("documentation-only still reaches the unconditional secrets job, no expensive checks", () => {
  assert.deepEqual(
    selectImpact(["docs/secret.md", "README.md", "docs/image.png"]),
    {
      codeql: false,
      mongo: false,
      supply: false,
      targets: [],
    },
  );
});
test("runtime scopes images while auth/API/config/shared changes reach Mongo", () => {
  for (const app of ["api", "worker"]) {
    assert.deepEqual(selectImpact([`apps/${app}/src/index.ts`]), {
      codeql: true,
      mongo: true,
      supply: true,
      targets: [app],
    });
    assert.deepEqual(selectImpact([`apps/${app}/Dockerfile`]).targets, [app]);
  }
  for (const path of [
    "packages/config/src/index.ts",
    "packages/adapters/mongo/src/index.ts",
    "packages/application/src/business-access.ts",
    "compose.yaml",
    ".dockerignore",
    "new-runtime.conf",
    "docs/new-runtime.ts",
  ]) {
    const result = selectImpact([path]);
    assert.equal(result.mongo, true, path);
    assert.deepEqual(result.targets, ["api", "worker"], path);
  }
});
test("full audits, manifests, lockfile and control-plane changes select every scanner", () => {
  const all = {
    codeql: true,
    mongo: true,
    supply: true,
    targets: ["api", "lockfile", "worker"],
  };
  assert.deepEqual(selectImpact([], true), all);
  for (const path of [
    "pnpm-lock.yaml",
    "apps/api/package.json",
    "packages/new/package.json",
    "pnpm-workspace.yaml",
    ".npmrc",
    ".github/workflows/cybops.yml",
    ".github/codeql/config.yml",
    "scripts/cybops/impact.mjs",
  ]) {
    assert.deepEqual(selectImpact([path]), all, path);
  }
});
test("deleted/renamed paths, arbitrary names and test scripts remain conservative", () => {
  assert.deepEqual(
    selectImpact(["apps/api/old.ts", "apps/worker/new.ts"]).targets,
    ["api", "worker"],
  );
  assert.equal(selectImpact(["scripts/check.mjs"]).codeql, true);
  assert.equal(
    selectImpact(["testing/business-exchange-limit.test.ts"]).mongo,
    true,
  );
  assert.deepEqual(
    selectImpact(["apps/api/src/a\nb.ts", "apps/api/src/$(whoami).ts"]).targets,
    ["api"],
  );
});
