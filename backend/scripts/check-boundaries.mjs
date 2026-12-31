#!/usr/bin/env node
/** Strict allowlists complement turbo boundaries' deny rules. */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
/** @type {Record<string, { name: string; allowed: string[] }>} */
const packages = {
  "packages/protocol": { name: "@engbench/protocol", allowed: [] },
  "packages/core": { name: "@engbench/core", allowed: ["@engbench/protocol"] },
  "packages/host": {
    name: "@engbench/host",
    allowed: ["@engbench/protocol", "@engbench/core"],
  },
  "packages/viewport": { name: "@engbench/viewport", allowed: [] },
  "packages/workbench-ui": {
    name: "@engbench/workbench-ui",
    allowed: ["@engbench/viewport"],
  },
  "packages/ui-catalogs": { name: "@engbench/ui-catalogs", allowed: [] },
  "packages/ui-studios": { name: "@engbench/ui-studios", allowed: [] },
  "packages/ui-domains": { name: "@engbench/ui-domains", allowed: [] },
  "packages/ui-sim-extras": { name: "@engbench/ui-sim-extras", allowed: [] },
  "apps/web": {
    name: "@engbench/web",
    allowed: [
      "@engbench/protocol",
      "@engbench/viewport",
      "@engbench/workbench-ui",
      "@engbench/ui-catalogs",
      "@engbench/ui-studios",
      "@engbench/ui-domains",
      "@engbench/ui-sim-extras",
    ],
  },
  "apps/desktop": {
    name: "@engbench/desktop",
    allowed: [
      "@engbench/protocol",
      "@engbench/host",
      "@engbench/viewport",
      "@engbench/workbench-ui",
      "@engbench/ui-catalogs",
      "@engbench/ui-studios",
      "@engbench/ui-domains",
      "@engbench/ui-sim-extras",
    ],
  },
};
const internalNames = new Set(Object.values(packages).map((pkg) => pkg.name));
/** @type {string[]} */
const errors = [];

/**
 * @param {string} directory
 * @returns {Promise<string[]>}
 */
async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await filesUnder(target)));
    else if (/\.(?:ts|tsx|js|mjs|py)$/.test(entry.name)) files.push(target);
  }
  return files;
}

for (const [directory, pkg] of Object.entries(packages)) {
  const manifest = JSON.parse(
    await readFile(path.join(root, directory, "package.json"), "utf8"),
  );
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const dependency of Object.keys(manifest[field] ?? {})) {
      if (internalNames.has(dependency) && !pkg.allowed.includes(dependency)) {
        errors.push(
          directory + " manifest dependency " + dependency + " is not allowed",
        );
      }
    }
  }
  const sourceFiles = await filesUnder(path.join(root, directory, "src"));
  for (const file of sourceFiles) {
    const source = await readFile(file, "utf8");
    const imports = [
      ...source.matchAll(
        /(?:from\s*|import\s*\(\s*|import\s*)["']([^"']+)["']/g,
      ),
    ].map((match) => match[1]);
    for (const specifier of imports) {
      if (internalNames.has(specifier) && !pkg.allowed.includes(specifier)) {
        errors.push(
          path.relative(root, file) + " imports forbidden package " + specifier,
        );
      }
      if (specifier.startsWith(".")) {
        const resolved = path.resolve(path.dirname(file), specifier);
        if (!resolved.startsWith(path.join(root, directory) + path.sep)) {
          errors.push(
            path.relative(root, file) +
              " crosses its package boundary with " +
              specifier,
          );
        }
      }
    }
  }
}

/** @type {Array<readonly [string, readonly string[]]>} */
const prohibitions = [
  [
    "apps/web/src",
    [
      "@engbench/core",
      "@engbench/host",
      "eng_core",
      "cadquery",
      "solidcraft",
      "node:fs",
      "node:child_process",
      "OCP",
    ],
  ],
  [
    "apps/desktop/src/renderer",
    [
      "@engbench/core",
      "@engbench/host",
      "eng_core",
      "cadquery",
      "solidcraft",
      "node:fs",
      "node:child_process",
      "OCP",
      'from "electron"',
      "from 'electron'",
      'import("electron")',
      "import('electron')",
    ],
  ],
  [
    "packages/protocol/src",
    [
      "@engbench/core",
      "@engbench/host",
      "@engbench/web",
      "node:fs",
      "node:child_process",
    ],
  ],
  [
    "packages/core/src",
    ["@engbench/host", "@engbench/web", "eng_core", "cadquery", "solidcraft"],
  ],
  [
    "python/eng_core/src",
    [
      "eng_mcp",
      "@engbench/",
      "react",
      "bracket",
      "drone",
      "bottle",
      "shopReach",
      "Bambu",
      "Rigol",
      "Korad",
      "Riden",
      "Pinecil",
      "Mitutoyo",
      "JLCPCB",
      "PCBWay",
      "SendCutSend",
    ],
  ],
  [
    "python/eng_mcp/src",
    ["cadquery", "solidcraft", "OCP", "pxr", "@engbench/"],
  ],
];
for (const [directory, forbidden] of prohibitions) {
  for (const file of await filesUnder(path.join(root, directory))) {
    const source = await readFile(file, "utf8");
    for (const term of forbidden) {
      if (source.includes(term))
        errors.push(
          path.relative(root, file) +
            " contains forbidden layer/product reference: " +
            term,
        );
    }
  }
}

if (errors.length) {
  console.error(
    "Boundary check failed:\n" +
      errors.map((error) => " - " + error).join("\n"),
  );
  process.exit(1);
}
console.log(
  "Boundary check passed: strict package allowlists and layer/source rules.",
);
