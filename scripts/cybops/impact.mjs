import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Secrets are ALWAYS scanned, including documentation and deleted files.
// Non-PR events are full audits. Only known documentation avoids heavy scans.
export function selectImpact(paths, full = false) {
  let codeql = full;
  let mongo = full;
  const targets = new Set(full ? ["lockfile", "api", "worker"] : []);
  for (const path of paths) {
    if (
      /\.(?:md|markdown)$/i.test(path) ||
      /^docs\/.*\.(?:svg|png|jpe?g|webp)$/i.test(path) ||
      /^docs\/archify\/(?:[\w-]+\.html|[\w-]+\.(?:architecture|workflow|sequence|dataflow|lifecycle|erd|class|tree|timeline|waterfall)\.json|\.gitignore|licenses\/(?:LICENSE(?:-MIT)?|NOTICE|JetBrainsMono-OFL\.txt))$/.test(
        path,
      ) ||
      /^(LICENSE|NOTICE)$/.test(path)
    )
      continue;
    if (
      /^(\.github\/workflows\/|\.github\/dependabot\.yml|\.github\/codeql\/|scripts\/cybops\/)/.test(
        path,
      )
    ) {
      return selectImpact([], true);
    }
    if (
      /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.cjs)$/.test(
        path,
      )
    ) {
      return selectImpact([], true);
    }
    if (/\.[cm]?[jt]sx?$/.test(path) || /(^|\/)tsconfig[^/]*\.json$/.test(path))
      codeql = true;
    if (/^apps\/(api|worker)\//.test(path)) {
      targets.add(path.split("/")[1]);
      mongo = true;
    } else if (
      /^packages\//.test(path) ||
      !/^(testing\/|scripts\/|\.github\/)/.test(path)
    ) {
      // Shared adapters/config/domain or unclassified runtime/build config.
      codeql = mongo = true;
      targets.add("api");
      targets.add("worker");
    }
    if (/(auth|business-access|business-exchange-limit)/i.test(path))
      mongo = true;
  }
  return {
    codeql,
    mongo,
    supply: targets.size > 0,
    targets: [...targets].sort(),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  let impact;
  if (args.length === 1 && args[0] === "--all") {
    impact = selectImpact([], true);
  } else if (
    args.length === 2 &&
    args[0] === "--base" &&
    /^[a-f0-9]{40}$/.test(args[1])
  ) {
    // NUL delimiters + no rename detection ensure both sides of renames and
    // deletions select their original component. No shell or PR strings eval'd.
    const paths = execFileSync(
      "git",
      ["diff", "--name-only", "--no-renames", "-z", `${args[1]}...HEAD`],
      { maxBuffer: 32 * 1024 * 1024 },
    )
      .toString()
      .split("\0")
      .filter(Boolean);
    impact = selectImpact(paths);
  } else {
    throw new Error(
      "Usage: node scripts/cybops/impact.mjs --all | --base <40-char SHA>",
    );
  }
  const outputs = {
    ...impact,
    targets: JSON.stringify(impact.targets.length ? impact.targets : ["none"]),
  };
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(outputs)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(""),
    );
  }
  // Only fixed check names/booleans; never print paths or file contents.
  console.log(JSON.stringify(impact));
}
