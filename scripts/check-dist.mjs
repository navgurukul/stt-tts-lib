// Checks the built package: every entry point in package.json exists, and the
// React-free entry really is React-free (including the chunks it loads).
// Run after `npm run build`.
import { existsSync, readFileSync, readdirSync } from "node:fs";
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

// The stop-word model's package is large and optional: it may only be
// loaded when asked for, never when an entry point is loaded.
for (const file of readdirSync(resolve(root, "dist"), { recursive: true })) {
  if (!/\.(mjs|cjs)$/.test(String(file))) continue;
  const source = readFileSync(resolve(root, "dist", String(file)), "utf8");
  const uses = source.match(/["']vosk-browser["']/g)?.length ?? 0;
  const lazy =
    source.match(
      /import\(\s*["']vosk-browser["']\s*\)|\(\)\s*=>\s*(?:__toESM\()?require\(\s*["']vosk-browser["']\s*\)/g,
    )?.length ?? 0;
  if (uses !== lazy) {
    problems.push(
      `dist/${file} loads "vosk-browser" when it is loaded itself — it must only be loaded with import() when the stop-word model is turned on`,
    );
  }
}

if (problems.length > 0) {
  console.error("dist check failed:\n" + problems.map((p) => `  - ${p}`).join("\n"));
  process.exit(1);
}
console.log("dist check passed");
