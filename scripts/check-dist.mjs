// Checks the built package: every entry point in package.json exists, and the
// React-free entry really is React-free (including the chunks it loads).
// Run after `npm run build`.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const problems = [];

for (const [name, target] of Object.entries(pkg.exports)) {
  if (typeof target === "string") continue;
  for (const condition of ["import", "require"]) {
    for (const kind of ["types", "default"]) {
      const file = target[condition]?.[kind];
      if (!file) {
        problems.push(`exports["${name}"].${condition}.${kind} is missing`);
      } else if (!existsSync(resolve(root, file))) {
        problems.push(`exports["${name}"].${condition}.${kind} → ${file} does not exist`);
      }
    }
  }
}

/** Collect every bare module a built file imports, following local chunks. */
function externalImports(entry) {
  const seen = new Set();
  const external = new Set();
  const queue = [resolve(root, entry)];
  const pattern =
    /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g;

  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier.startsWith(".")) {
        queue.push(resolve(dirname(file), specifier));
      } else {
        external.add(specifier);
      }
    }
  }
  return external;
}

for (const entry of ["dist/core/index.mjs", "dist/core/index.cjs"]) {
  const imports = externalImports(entry);
  if (imports.size === 0) {
    problems.push(`${entry}: no imports found (was the package built?)`);
  }
  for (const specifier of imports) {
    if (specifier === "react" || specifier.startsWith("react/")) {
      problems.push(`${entry} imports "${specifier}" — the core entry must work without React`);
    }
  }
}

if (problems.length > 0) {
  console.error("dist check failed:\n" + problems.map((p) => `  - ${p}`).join("\n"));
  process.exit(1);
}
console.log("dist check passed");
