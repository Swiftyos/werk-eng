#!/usr/bin/env node
/** Select and run fast tests for changed source paths. */
import { execFile, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @typedef {{command: string, args: string[], label: string}} TestCommand
 * @typedef {{name: string, directory: string, dependencies: string[]}} Package
 * @typedef {{name: string, directory: string, dependencies: string[], testArgs: string[], testGlob: string | null}} JavaScriptPackage
 * @typedef {{full: boolean, allPython: boolean, allRust: boolean, boundaries: boolean, jsPackages: Set<string>, jsTests: Map<string, Set<string>>, pythonTests: Set<string>, rustCrates: Set<string>, scriptTests: Set<string>}} Selection
 * @typedef {{files: Set<string>, tests: Set<string>, reverse: Map<string, Set<string>>}} JavaScriptGraph
 * @typedef {{module: string, test: boolean, imports: Set<string>}} PythonFile
 * @typedef {{staged: boolean, dependents: boolean, affectedOnly: boolean, fileLevel: boolean, dryRun: boolean, timeout: number, base: string | null}} CliOptions
 */

/** @param {string} file */
function portable(file) {
  return file.split(path.sep).join("/");
}

/** @param {string} directory @param {(file: string) => boolean} [accept] */
async function walkFiles(directory, accept = () => true) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === "ENOENT") return [];
    throw error;
  }
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walkFiles(target, accept)));
    else if (entry.isFile() && accept(target)) files.push(target);
  }
  return files;
}

/** @param {string} directory @param {string} parent */
function inside(directory, parent) {
  const relative = path.relative(parent, directory);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

/** @param {string | undefined} script */
function parseJsTestScript(script) {
  const match = script?.match(
    /^node\s+((?:--import\s+(?:"[^"]+"|\S+)\s+)*)--test\s+"?([^"\s]+)"?$/,
  );
  if (!match) return { args: [], glob: null };
  /** @type {string[]} */
  const args = [];
  for (const item of match[1].matchAll(/--import\s+(?:"([^"]+)"|(\S+))/g))
    args.push("--import", item[1] ?? item[2]);
  return { args, glob: match[2] };
}

/** @param {string} root */
async function loadJsPackages(root) {
  /** @type {JavaScriptPackage[]} */
  const packages = [];
  for (const group of ["apps", "packages"]) {
    const groupPath = path.join(root, group);
    let entries;
    try {
      entries = await readdir(groupPath, { withFileTypes: true });
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(groupPath, entry.name);
      const manifest =
        /** @type {{name?: string, dependencies?: Record<string, string>, devDependencies?: Record<string, string>, scripts?: {test?: string}}} */ (
          JSON.parse(
            await readFile(path.join(directory, "package.json"), "utf8"),
          )
        );
      if (!manifest.name)
        throw new Error("Missing package name in " + directory);
      const testScript = parseJsTestScript(manifest.scripts?.test);
      packages.push({
        name: manifest.name,
        directory,
        dependencies: Object.keys({
          ...manifest.dependencies,
          ...manifest.devDependencies,
        }),
        testArgs: testScript.args,
        testGlob: testScript.glob,
      });
    }
  }
  const names = new Set(packages.map((pkg) => pkg.name));
  for (const pkg of packages)
    pkg.dependencies = pkg.dependencies.filter((dependency) =>
      names.has(dependency),
    );
  return packages;
}

/**
 * @param {Iterable<string>} direct
 * @param {Package[]} packages
 * @param {boolean} includeDependents
 */
function withDependents(direct, packages, includeDependents) {
  const selected = new Set(direct);
  if (!includeDependents) return selected;
  const reverse = new Map();
  for (const pkg of packages) {
    for (const dependency of pkg.dependencies) {
      if (!reverse.has(dependency)) reverse.set(dependency, new Set());
      reverse.get(dependency).add(pkg.name);
    }
  }
  const queue = [...selected];
  for (let index = 0; index < queue.length; index += 1) {
    for (const dependent of reverse.get(queue[index]) ?? []) {
      if (selected.has(dependent)) continue;
      selected.add(dependent);
      queue.push(dependent);
    }
  }
  return selected;
}

const JS_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];
const JS_EXCLUDES = [
  "**/node_modules/**",
  "**/dist/**",
  "**/out/**",
  "**/.turbo/**",
];

/** @param {JavaScriptPackage} pkg @param {string[]} includes */
function readJavaScriptFiles(pkg, includes) {
  return ts.sys
    .readDirectory(pkg.directory, JS_EXTENSIONS, JS_EXCLUDES, includes)
    .map((file) => path.resolve(file));
}

/** @param {JavaScriptPackage} pkg @returns {Promise<JavaScriptGraph>} */
async function loadJavaScriptGraph(pkg) {
  const files = new Set(readJavaScriptFiles(pkg, ["**/*"]));
  const tests = new Set(
    pkg.testGlob ? readJavaScriptFiles(pkg, [pkg.testGlob]) : [],
  );
  /** @type {Map<string, Set<string>>} */
  const reverse = new Map();
  const compilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    allowImportingTsExtensions: true,
  };
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const processed = ts.preProcessFile(source, true, true);
    for (const dependency of [
      ...processed.importedFiles,
      ...processed.referencedFiles,
    ]) {
      const resolved = ts.resolveModuleName(
        dependency.fileName,
        file,
        compilerOptions,
        ts.sys,
      ).resolvedModule?.resolvedFileName;
      if (!resolved) continue;
      const imported = path.resolve(resolved);
      if (!files.has(imported)) continue;
      if (!reverse.has(imported)) reverse.set(imported, new Set());
      reverse.get(imported)?.add(file);
    }
  }
  return { files, tests, reverse };
}

/** @param {string} changed @param {JavaScriptGraph} graph */
function affectedJavaScriptTests(changed, graph) {
  const tests = new Set();
  const visited = new Set([changed]);
  const queue = [changed];
  for (let index = 0; index < queue.length; index += 1) {
    for (const importer of graph.reverse.get(queue[index]) ?? []) {
      if (graph.tests.has(importer)) tests.add(importer);
      if (visited.has(importer)) continue;
      visited.add(importer);
      queue.push(importer);
    }
  }
  return tests;
}

/** @param {Selection} selection @param {JavaScriptPackage} pkg @param {string} file */
function selectJavaScriptTest(selection, pkg, file) {
  if (!selection.jsTests.has(pkg.name))
    selection.jsTests.set(pkg.name, new Set());
  selection.jsTests.get(pkg.name)?.add(file);
}

/** @param {string} root */
async function loadRustCrates(root) {
  const manifests = await walkFiles(path.join(root, "rust"), (file) =>
    file.endsWith("Cargo.toml"),
  );
  /** @type {Package[]} */
  const crates = [];
  for (const manifest of manifests) {
    const directory = path.dirname(manifest);
    if (directory === path.join(root, "rust")) continue;
    const source = await readFile(manifest, "utf8");
    const name = source.match(/\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m)?.[1];
    if (!name) throw new Error("Missing crate name in " + manifest);
    /** @type {string[]} */
    const dependencies = [];
    for (const match of source.matchAll(
      /^[A-Za-z0-9_-]+\s*=\s*\{([^}\n]*)\}/gm,
    )) {
      const dependencyPath = match[1].match(/path\s*=\s*"([^"]+)"/)?.[1];
      if (dependencyPath)
        dependencies.push(portable(path.resolve(directory, dependencyPath)));
    }
    crates.push({ name, directory: portable(directory), dependencies });
  }
  const directories = new Map(
    crates.map((crate) => [crate.directory, crate.name]),
  );
  for (const crate of crates)
    crate.dependencies = crate.dependencies
      .map((dependency) => directories.get(dependency))
      .filter((dependency) => dependency !== undefined);
  return crates;
}

/** @param {string} sourcePath */
function pythonModule(sourcePath) {
  const withoutExtension = sourcePath.replace(/\.py$/, "");
  const withoutInit = withoutExtension.replace(/(^|\/)__init__$/, "");
  return withoutInit.replaceAll("/", ".").replace(/\.$/, "");
}

/**
 * @param {string} source
 * @param {string} module
 * @param {boolean} isInit
 * @param {Set<string>} knownModules
 */
function pythonImports(source, module, isInit, knownModules) {
  const imports = new Set();
  const packageParts = isInit
    ? module.split(".")
    : module.split(".").slice(0, -1);
  /** @param {string | undefined} imported */
  const addModule = (imported) => {
    if (!imported) return;
    const candidate = imported.replace(/\s+as\s+[A-Za-z_]\w*$/, "").trim();
    if (knownModules.has(candidate)) imports.add(candidate);
  };
  for (const match of source.matchAll(
    /^[ \t]*from[ \t]+(\.*)([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?[ \t]+import[ \t]+(\([^)]*\)|[^\n]+)/gm,
  )) {
    const dots = match[1];
    const importedModule = match[2];
    let base = importedModule ?? "";
    if (dots) {
      const parts = packageParts.slice(
        0,
        Math.max(0, packageParts.length - (dots.length - 1)),
      );
      if (importedModule) parts.push(...importedModule.split("."));
      base = parts.join(".");
    }
    addModule(base);
    const names = match[3]
      .replace(/[()]/g, "")
      .replace(/#.*$/gm, "")
      .split(",");
    for (const name of names) {
      const importedName = name.trim().split(/\s+/)[0];
      if (!importedName || importedName === "*") continue;
      addModule(base ? base + "." + importedName : importedName);
    }
  }
  for (const match of source.matchAll(/^[ \t]*import[ \t]+([^\n]+)/gm)) {
    for (const item of match[1].split(",")) addModule(item);
  }
  return imports;
}

/** @param {string} root */
async function loadPythonFiles(root) {
  const files = await walkFiles(path.join(root, "python"), (file) =>
    file.endsWith(".py"),
  );
  /** @type {Map<string, PythonFile>} */
  const records = new Map();
  const knownModules = new Set();
  for (const file of files) {
    const relative = portable(path.relative(root, file));
    const sourceMarker = relative.indexOf("/src/");
    if (sourceMarker >= 0) {
      const module = pythonModule(relative.slice(sourceMarker + 5));
      knownModules.add(module);
      records.set(relative, { module, test: false, imports: new Set() });
    } else if (relative.includes("/tests/")) {
      records.set(relative, {
        module: relative,
        test: true,
        imports: new Set(),
      });
    }
  }
  for (const [relative, record] of records) {
    const source = await readFile(path.join(root, relative), "utf8");
    record.imports = pythonImports(
      source,
      record.module,
      relative.endsWith("/__init__.py"),
      knownModules,
    );
    if (!record.test) {
      const parts = record.module.split(".");
      for (let length = 1; length < parts.length; length += 1) {
        const parent = parts.slice(0, length).join(".");
        if (knownModules.has(parent)) record.imports.add(parent);
      }
    }
  }
  return records;
}

/**
 * @param {Set<string>} changedModules
 * @param {Map<string, PythonFile>} records
 * @param {boolean} includeDependents
 */
function affectedPythonTests(changedModules, records, includeDependents) {
  /** @type {Map<string, Set<string>>} */
  const reverse = new Map();
  for (const [relative, record] of records) {
    for (const imported of record.imports) {
      let importers = reverse.get(imported);
      if (!importers) {
        importers = new Set();
        reverse.set(imported, importers);
      }
      importers.add(relative);
    }
  }
  /** @type {Set<string>} */
  const selected = new Set();
  for (const changed of changedModules) {
    /** @type {Map<string, number>} */
    const distances = new Map([[changed, 0]]);
    /** @type {Map<string, number>} */
    const found = new Map();
    const queue = [changed];
    for (let index = 0; index < queue.length; index += 1) {
      const module = queue[index];
      const distance = distances.get(module);
      if (distance === undefined) continue;
      for (const importer of reverse.get(module) ?? []) {
        const record = records.get(importer);
        if (!record) continue;
        const next = distance + 1;
        if (record.test) {
          const previous = found.get(importer);
          if (previous === undefined || next < previous)
            found.set(importer, next);
        } else {
          const previous = distances.get(record.module);
          if (previous === undefined || next < previous) {
            distances.set(record.module, next);
            queue.push(record.module);
          }
        }
      }
    }
    if (includeDependents) {
      for (const test of found.keys()) selected.add(test);
    } else if (found.size) {
      const nearest = Math.min(...found.values());
      for (const [test, distance] of found)
        if (distance === nearest) selected.add(test);
    }
  }
  return selected;
}

/** @returns {Selection} */
function emptySelection() {
  return {
    full: false,
    allPython: false,
    allRust: false,
    boundaries: false,
    jsPackages: new Set(),
    jsTests: new Map(),
    pythonTests: new Set(),
    rustCrates: new Set(),
    scriptTests: new Set(),
  };
}

/**
 * @param {string} root
 * @param {string[]} changedFiles
 * @param {boolean} includeDependents
 * @param {boolean} fileLevel
 */
export async function buildPlan(
  root,
  changedFiles,
  includeDependents = false,
  fileLevel = false,
) {
  const selection = emptySelection();
  const files = [...new Set(changedFiles.map(portable))].sort();
  const jsPackages = await loadJsPackages(root);
  const rustCrates = await loadRustCrates(root);
  const pythonRecords = await loadPythonFiles(root);
  /** @type {Map<string, JavaScriptGraph>} */
  const javaScriptGraphs = new Map();
  if (fileLevel)
    await Promise.all(
      jsPackages.map(async (pkg) => {
        javaScriptGraphs.set(pkg.name, await loadJavaScriptGraph(pkg));
      }),
    );
  /** @type {Set<string>} */
  const changedPythonModules = new Set();
  let needsPythonGraph = false;

  for (const file of files) {
    if (file.startsWith("../") || path.isAbsolute(file))
      throw new Error("Unsafe changed path: " + file);
    if (/\.(?:md|markdown|rst)$/.test(file) || file === "LICENSE") continue;
    if (
      [
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "turbo.json",
        "tsconfig.base.json",
        "tsconfig.scripts.json",
        ".github/workflows/ci.yml",
      ].includes(file)
    ) {
      selection.full = true;
      continue;
    }
    if (["pyproject.toml", "uv.lock", "pytest.ini"].includes(file)) {
      selection.allPython = true;
      continue;
    }
    if (file === "rust/Cargo.toml" || file === "rust/Cargo.lock") {
      selection.allRust = true;
      continue;
    }
    if (file.startsWith("schema/") || file.startsWith("examples/")) {
      selection.allPython = true;
      continue;
    }
    if (file === "scripts/check-boundaries.mjs") {
      selection.boundaries = true;
      continue;
    }
    if (file === "scripts/install_engineering_tools.py") {
      selection.pythonTests.add(
        "python/eng_core/tests/test_install_engineering_tools.py",
      );
      continue;
    }
    if (file === "scripts/test-affected.mjs") {
      selection.scriptTests.add("scripts/test-affected.test.mjs");
      continue;
    }
    if (file === "scripts/check-commit-message.mjs") {
      selection.scriptTests.add("scripts/check-commit-message.test.mjs");
      continue;
    }
    if (/^scripts\/[^/]+\.test\.mjs$/.test(file)) {
      selection.scriptTests.add(file);
      continue;
    }

    const absoluteFile = path.resolve(root, file);
    const jsPackage = jsPackages.find((pkg) =>
      inside(absoluteFile, pkg.directory),
    );
    if (jsPackage) {
      if (!fileLevel) {
        selection.jsPackages.add(jsPackage.name);
        continue;
      }
      const graph = javaScriptGraphs.get(jsPackage.name);
      if (!graph)
        throw new Error("Missing JavaScript graph for " + jsPackage.name);
      if (graph.tests.has(absoluteFile)) {
        selectJavaScriptTest(selection, jsPackage, absoluteFile);
      } else if (graph.files.has(absoluteFile)) {
        const tests = affectedJavaScriptTests(absoluteFile, graph);
        if (!tests.size) selection.full = true;
        for (const testFile of tests)
          selectJavaScriptTest(selection, jsPackage, testFile);
      } else selection.full = true;
      continue;
    }
    const rustCrate = rustCrates
      .filter((crate) => inside(absoluteFile, crate.directory))
      .sort((left, right) => right.directory.length - left.directory.length)[0];
    if (rustCrate) {
      selection.rustCrates.add(rustCrate.name);
      continue;
    }
    if (/^python\/[^/]+\/tests\/test_[^/]*\.py$/.test(file)) {
      if (pythonRecords.has(file)) selection.pythonTests.add(file);
      else selection.allPython = true;
      continue;
    }
    const sourceMarker = file.indexOf("/src/");
    if (
      file.startsWith("python/") &&
      sourceMarker >= 0 &&
      file.endsWith(".py")
    ) {
      const module = pythonModule(file.slice(sourceMarker + 5));
      if (
        [...pythonRecords.values()].some((record) => record.module === module)
      ) {
        changedPythonModules.add(module);
        needsPythonGraph = true;
      } else selection.allPython = true;
      continue;
    }
    if (file.startsWith("python/")) {
      selection.allPython = true;
      continue;
    }
    if (
      file.startsWith("scripts/") ||
      /\.(?:ts|tsx|js|mjs|cjs|py|rs)$/.test(file)
    ) {
      selection.full = true;
      continue;
    }
  }

  if (needsPythonGraph) {
    for (const test of affectedPythonTests(
      changedPythonModules,
      pythonRecords,
      includeDependents,
    ))
      selection.pythonTests.add(test);
  }
  selection.jsPackages = withDependents(
    selection.jsPackages,
    jsPackages,
    includeDependents,
  );
  selection.rustCrates = withDependents(
    selection.rustCrates,
    rustCrates,
    includeDependents,
  );
  return { files, selection };
}

/**
 * @param {string} root
 * @param {string[]} changedFiles
 * @param {boolean} includeDependents
 * @param {boolean} affectedOnly
 * @param {boolean} fileLevel
 * @returns {Promise<{files: string[], selection: Selection, commands: TestCommand[]}>}
 */
export async function planCommands(
  root,
  changedFiles,
  includeDependents = false,
  affectedOnly = false,
  fileLevel = false,
) {
  const { files, selection } = await buildPlan(
    root,
    changedFiles,
    includeDependents,
    fileLevel,
  );
  /** @type {TestCommand[]} */
  const commands = [];
  if (selection.full && !affectedOnly) {
    commands.push({
      command: "pnpm",
      args: ["test:fast"],
      label: "Full fast suite",
    });
    return { files, selection, commands };
  }
  if (selection.scriptTests.size)
    commands.push({
      command: "node",
      args: ["--test", ...[...selection.scriptTests].sort()],
      label: "Test tooling",
    });
  if (selection.boundaries)
    commands.push({
      command: "pnpm",
      args: ["boundaries"],
      label: "Boundaries",
    });
  if (selection.jsPackages.size) {
    const args = ["turbo", "run", "test"];
    for (const name of [...selection.jsPackages].sort())
      args.push("--filter=" + name);
    commands.push({
      command: "pnpm",
      args,
      label: "Affected JavaScript packages",
    });
  }
  if (selection.jsTests.size) {
    const packages = await loadJsPackages(root);
    for (const [name, tests] of [...selection.jsTests.entries()].sort(
      ([left], [right]) => left.localeCompare(right),
    )) {
      const pkg = packages.find((candidate) => candidate.name === name);
      if (!pkg?.testGlob)
        throw new Error("Unsupported JavaScript test command for " + name);
      const testFiles = [...tests]
        .map((file) => portable(path.relative(pkg.directory, file)))
        .sort();
      commands.push({
        command: "pnpm",
        args: [
          "--filter",
          name,
          "exec",
          "node",
          ...pkg.testArgs,
          "--test",
          ...testFiles,
        ],
        label: "Affected JavaScript tests (" + name + ")",
      });
    }
  }
  if (selection.allPython || selection.pythonTests.size) {
    const args = ["run", "--all-packages", "pytest", "-q"];
    if (!selection.allPython) args.push(...[...selection.pythonTests].sort());
    commands.push({ command: "uv", args, label: "Affected Python tests" });
  }
  if (selection.allRust || selection.rustCrates.size) {
    const args = ["test", "--manifest-path", "rust/Cargo.toml"];
    if (selection.allRust) args.push("--workspace");
    else
      for (const name of [...selection.rustCrates].sort())
        args.push("-p", name);
    commands.push({ command: "cargo", args, label: "Affected Rust crates" });
  }
  return { files, selection, commands };
}

/** @param {string[]} args @returns {CliOptions} */
export function parseArgs(args) {
  /** @type {CliOptions} */
  const options = {
    staged: false,
    dependents: false,
    affectedOnly: false,
    fileLevel: false,
    dryRun: false,
    timeout: 0,
    base: null,
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--staged") options.staged = true;
    else if (argument === "--dependents") options.dependents = true;
    else if (argument === "--affected-only") options.affectedOnly = true;
    else if (argument === "--file-level") options.fileLevel = true;
    else if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--base" || argument === "--timeout") {
      const value = args[index + 1];
      if (!value) throw new Error(argument + " requires a value");
      index += 1;
      if (argument === "--base") options.base = value;
      else {
        options.timeout = Number(value);
        if (!Number.isFinite(options.timeout) || options.timeout <= 0)
          throw new Error("--timeout must be a positive number of seconds");
      }
    } else throw new Error("Unknown argument: " + argument);
  }
  if (options.staged && options.base)
    throw new Error("Use either --staged or --base");
  return options;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @returns {Promise<string>}
 */
async function gitOutput(command, args) {
  const result = await execFileAsync("git", [command, ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return result.stdout;
}

/** @param {string} output */
function nullSeparated(output) {
  return output.split("\0").filter(Boolean);
}

/** @param {CliOptions} options */
async function changedFiles(options) {
  if (options.staged)
    return nullSeparated(
      await gitOutput("diff", [
        "--cached",
        "--name-only",
        "--no-renames",
        "--diff-filter=ACMRD",
        "-z",
      ]),
    );
  if (options.base) {
    const base = (await gitOutput("merge-base", ["HEAD", options.base])).trim();
    return nullSeparated(
      await gitOutput("diff", [
        "--name-only",
        "--no-renames",
        "--diff-filter=ACMRD",
        "-z",
        base,
        "HEAD",
      ]),
    );
  }
  if (options.dependents) {
    let baseRef = null;
    try {
      baseRef = (
        await gitOutput("rev-parse", [
          "--abbrev-ref",
          "--symbolic-full-name",
          "@{upstream}",
        ])
      ).trim();
    } catch {
      for (const candidate of ["origin/main", "origin/master"]) {
        try {
          await gitOutput("rev-parse", ["--verify", candidate]);
          baseRef = candidate;
          break;
        } catch {
          // Try the next remote default branch.
        }
      }
    }
    if (!baseRef) return null;
    const base = (await gitOutput("merge-base", ["HEAD", baseRef])).trim();
    return nullSeparated(
      await gitOutput("diff", [
        "--name-only",
        "--no-renames",
        "--diff-filter=ACMRD",
        "-z",
        base,
        "HEAD",
      ]),
    );
  }
  const tracked = nullSeparated(
    await gitOutput("diff", [
      "--name-only",
      "--no-renames",
      "--diff-filter=ACMRD",
      "-z",
      "HEAD",
    ]),
  );
  const untracked = nullSeparated(
    await gitOutput("ls-files", ["--others", "--exclude-standard", "-z"]),
  );
  return [...tracked, ...untracked];
}

/**
 * @param {TestCommand} command
 * @param {number} timeoutMs
 * @returns {Promise<{code: number, timedOut: boolean}>}
 */
function runCommand(command, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(command.command, command.args, {
      cwd: ROOT,
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    let settled = false;
    let timedOut = false;
    /** @param {{code: number, timedOut: boolean}} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try {
          if (process.platform === "win32") child.kill("SIGKILL");
          else process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }, timeoutMs);
    child.on("error", (error) => {
      console.error(error.message);
      finish({ code: 1, timedOut });
    });
    child.on("exit", (code) => finish({ code: code ?? 1, timedOut }));
  });
}

/** @param {string[]} argv */
export async function main(argv) {
  const options = parseArgs(argv);
  const changed = await changedFiles(options);
  if (!changed) {
    console.warn("No upstream base found; running the full fast suite.");
    const plan = await planCommands(
      ROOT,
      ["package.json"],
      options.dependents,
      options.affectedOnly,
      options.fileLevel,
    );
    return executePlan(plan, options);
  }
  const plan = await planCommands(
    ROOT,
    changed,
    options.dependents,
    options.affectedOnly,
    options.fileLevel,
  );
  return executePlan(plan, options);
}

/**
 * @param {{files: string[], selection: Selection, commands: TestCommand[]}} plan
 * @param {CliOptions} options
 */
async function executePlan(plan, options) {
  console.log("Changed files: " + (plan.files.join(", ") || "(none)"));
  const disabledFallback = options.affectedOnly && plan.selection.full;
  if (disabledFallback)
    console.warn(
      "Full-suite fallback disabled; using affected fast tests only.",
    );
  if (!plan.commands.length) {
    if (disabledFallback && !options.dryRun) {
      console.error(
        "No affected fast tests selected; run pnpm test:fast explicitly.",
      );
      return 1;
    }
    console.log("No affected fast tests.");
    return 0;
  }
  for (const command of plan.commands)
    console.log(
      command.label + ": " + [command.command, ...command.args].join(" "),
    );
  if (options.dryRun) return 0;
  const started = Date.now();
  for (const command of plan.commands) {
    const remaining = options.timeout
      ? options.timeout * 1000 - (Date.now() - started)
      : 0;
    if (options.timeout && remaining <= 0) {
      console.error("Affected test time budget exhausted.");
      return 124;
    }
    console.log("\nRunning " + command.label + "...");
    const result = await runCommand(command, remaining || 0x7fffffff);
    if (result.timedOut) {
      console.error(
        "Affected test time budget exhausted after " + options.timeout + "s.",
      );
      return 124;
    }
    if (result.code !== 0) return result.code;
  }
  console.log(
    "Affected tests passed in " +
      ((Date.now() - started) / 1000).toFixed(1) +
      "s.",
  );
  return 0;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
