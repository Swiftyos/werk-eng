import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { lstat, open, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NativeDocument } from "./native-types.ts";

const CLI = "/Applications/SolidCraft.app/Contents/MacOS/solidcraft-cli";
const inspect = { command: "document.inspect", params: { measure: false } };
const sandbox = `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders"))
(allow file-write* file-read-data (subpath (param "ROOT")))`;

function appVersion() {
  const plist = readFileSync("/Applications/SolidCraft.app/Contents/Info.plist", "utf8");
  return plist.match(/CFBundleShortVersionString<\/key>\s*<string>([^<]+)/)?.[1] ?? "CLI";
}

export function engineVersion(): string {
  try {
    const { size, mtimeMs } = statSync(CLI);
    return `solidcraft-cli:${appVersion()}:1:${size}:${mtimeMs}`;
  } catch {
    throw new Error(`SolidCraft CLI not found at ${CLI}. Install SolidCraft for macOS to open native designs.`);
  }
}

type Edit = { id: string; key?: string; value: number | boolean | string };
type Command = { command: string; params: object };
type Feature = NativeDocument["features"][number];
type Timeline = {
  id: number; name: string; suppressed: boolean; rolled_back: boolean;
  warning?: string; error?: string;
};
type Detail = Timeline & {
  type: string;
  definition: Record<string, unknown>;
  inputs?: { label: string; expression: string; unit?: string }[];
};
type Summary = {
  units: string;
  metadata?: {finishes?: Record<string, unknown>};
  timeline: Timeline[];
  bodies: { name: string; feature: number; visible: boolean }[];
  params: { name: string; model: boolean; expression: string; unit: string; error?: string }[];
};

// Never invoke a design as a positional script. Only our fixed commands go to stdin;
// --in is always a native archive in the caller's private staging directory.
function run(dir: string, commands: Command[], warnings: Set<string>, args: string[] = [], saved = false) {
  return new Promise<unknown[]>((resolve, reject) => {
    const child = execFile("/usr/bin/sandbox-exec", [
      "-D", `ROOT=${dir}`, "-p", sandbox, CLI, "run", "-", "--in", saved ? "output.sc" : "input.sc",
      "--results", ...args,
    ], {
      cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin" },
      timeout: 180_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, encoding: "utf8",
    }, (err, stdout, stderr) => {
      try {
        if (err) throw new Error(`SolidCraft: ${stderr.trim().slice(-1200) || err.signal || err.code || 'command failed'}`);
        const results = JSON.parse(stdout);
        if (!Array.isArray(results) || results.length !== commands.length) throw new Error("Incomplete SolidCraft reply");
        for (const line of stderr.trim().split("\n")) {
          // Per-step warnings are also reported by name in the timeline below.
          if (line && !/^-: step \d+: warning:/.test(line)) warnings.add(line.slice(0, 1200));
        }
        resolve(results);
      } catch (error) { reject(error); }
    });
    child.stdin?.on("error", reject).end(JSON.stringify({ commands }));
  });
}

function literal(expr: string) {
  return /^-?\d+(?:\.\d+)?$/.test(expr) && Number.isFinite(+expr) ? +expr : expr;
}

function namedParameters(summary: Summary): Feature[] {
  return summary.params.filter(p => !p.model).map(p => ({
    id: `param:${p.name}`, name: p.name, type: "parameter", suppressed: false, canSuppress: false,
    bodyIds: [], parameters: [{ key: "expression", value: literal(p.expression), unit: p.unit, editable: !p.error }],
  }));
}

function feature(detail: Detail, summary: Summary): Feature {
  const def = detail.definition;
  const names = new Set<string>();
  for (const key of ["body_names", "targets", "bodies"]) {
    const list = def[key];
    if (Array.isArray(list)) for (const name of list) if (typeof name === "string") names.add(name);
  }
  if (typeof def.body === "string") names.add(def.body);
  const bodies = summary.bodies.filter(b => b.feature === detail.id || names.has(b.name) ||
    (!detail.suppressed && !names.size && summary.bodies.length === 1 && ["cut", "join", "intersect"].includes(String(def.operation))));
  return {
    id: String(detail.id), name: detail.name, type: detail.type,
    bodyIds: bodies.map(b => `body:${b.name}`), suppressed: detail.suppressed, canSuppress: !detail.rolled_back,
    parameters: (detail.inputs ?? []).map(input => {
      // Expose only unambiguous scalar fields of timeline.inspect's stored definition.
      const key = input.label.toLowerCase().replace(/ /g, "_");
      const editable = !detail.rolled_back && Object.hasOwn(def, key) && def[key] === input.expression;
      return { key, value: literal(input.expression), unit: input.unit, editable };
    }),
  };
}

function change(edit: Edit, item?: Feature): Command {
  if (!item || item.id !== edit.id) throw new Error("Unknown native feature");
  const { key, value } = edit;
  if (key === undefined) {
    if (!item.canSuppress || typeof value !== "boolean") throw new Error("Invalid suppression request");
    return { command: "timeline.suppress", params: { feature: +item.id, suppressed: value } };
  }
  const fields = item.parameters.filter(p => p.key === key);
  if (fields.length !== 1 || !fields[0].editable || !(typeof value === "number" && Number.isFinite(value) ||
    typeof value === "string" && value.trim() && value.length <= 512 && !/[\x00-\x1f]/.test(value))) {
    throw new Error("Invalid or read-only native parameter");
  }
  return item.id.startsWith("param:")
    ? { command: "parameters.change", params: { name: item.name, expression: String(value) } }
    : { command: "timeline.edit", params: { feature: +item.id, set: { [key]: String(value) } } };
}

// Resize only the JSON chunk. All bufferView offsets are relative to the untouched BIN chunk.
async function tagMeshes(file: string, bodies: NativeDocument["bodies"]) {
  const data = await readFile(file);
  if (data.toString("ascii", 0, 4) !== "glTF" || data.readUInt32LE(4) !== 2 || data.readUInt32LE(8) !== data.length ||
      data.toString("ascii", 16, 20) !== "JSON") throw new Error("Invalid native GLB");
  const end = 20 + data.readUInt32LE(12);
  const gltf = JSON.parse(data.toString("utf8", 20, end));
  gltf.asset.extras = { ...gltf.asset.extras, nativeMetres: true };
  const ids = new Map(bodies.map(b => [b.name, b.id]));
  if (ids.size !== bodies.length) throw new Error("Ambiguous native body names");
  let count = 0;
  for (const node of gltf.nodes) {
    if (node.mesh == null) continue;
    const partId = ids.get(node.name);
    if (!partId) throw new Error(`Cannot identify exported mesh: ${node.name}`);
    node.extras = { ...node.extras, partId };
    count++;
  }
  if (!count) throw new Error("No renderable native geometry");
  const json = Buffer.from(JSON.stringify(gltf));
  const pad = Buffer.alloc((4 - json.length % 4) % 4, 32);
  const out = Buffer.concat([data.subarray(0, 20), json, pad, data.subarray(end)]);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(json.length + pad.length, 12);
  await writeFile(file, out);
}

export async function runNative(dir: string, edit?: Edit, step = false): Promise<NativeDocument> {
  const version = appVersion();
  dir = await realpath(dir);
  const input = join(dir, "input.sc");
  for (const name of ["input.sc", "output.sc", "model.glb", "model.step"]) {
    const entry = await lstat(join(dir, name)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Expected private staging files");
  }
  const handle = await open(input, "r");
  try {
    const header = Buffer.alloc(4);
    await handle.read(header, 0, 4, 0);
    if (header.readUInt32LE() !== 0x04034b50) throw new Error("Expected a SolidCraft .sc archive");
  } finally { await handle.close(); }
  const warnings = new Set<string>();
  const [initial] = await run(dir, [inspect], warnings) as [Summary];
  const details = initial.timeline.map(t => ({ command: "timeline.inspect", params: { feature: t.id } }));
  if (edit) {
    let item = namedParameters(initial).find(p => p.id === edit.id);
    const command = details.find(d => String(d.params.feature) === edit.id);
    if (command) {
      const [detail] = await run(dir, [command], warnings) as [Detail];
      item = feature(detail, initial);
    }
    await run(dir, [change(edit, item)], warnings, ["--save", "output.sc"]);
  }
  const args = ["--out", "model.glb"];
  if (step) args.push("--out", "model.step");
  // For an edit, derive all geometry and metadata from a fresh open of the saved archive.
  const [summary, ...rows] = await run(dir, [inspect, ...details], warnings, args, !!edit) as [Summary, ...Detail[]];
  for (const t of summary.timeline) {
    if (t.error) throw new Error(`${t.name}: ${t.error}`);
    if (t.warning) warnings.add(`${t.name}: ${t.warning}`);
  }
  for (const p of summary.params) if (p.error) throw new Error(`${p.name}: ${p.error}`);
  const history = rows.map(row => feature(row, summary));
  const parameters = namedParameters(summary);
  for (const p of parameters) {
    // Only link direct dependencies. Do not guess from substrings or evaluation order.
    const users = history.filter(f => f.parameters.some(input => input.value === p.name));
    p.bodyIds = [...new Set(users.flatMap(f => f.bodyIds))];
  }
  const features = [...parameters, ...history];
  if (edit) {
    const item = features.find(f => f.id === edit.id);
    const actual = edit.key === undefined ? item?.suppressed : item?.parameters.find(p => p.key === edit.key)?.value;
    if (actual === undefined || actual !== (typeof edit.value === "string" ? literal(edit.value.trim()) : edit.value)) {
      throw new Error("Saved SolidCraft edit did not verify on reopen");
    }
  }
  const bodies = summary.bodies.map(b => {
    const id = 'body:' + b.name;
    const rules = summary.metadata?.finishes;
    const finish = rules?.[id] ?? rules?.[b.name];
    return { name: b.name, id, ...(typeof finish === 'string' ? {finish} : {}) };
  });
  await tagMeshes(join(dir, "model.glb"), bodies);
  return { version, units: summary.units, features, bodies, warnings: [...warnings] };
}
