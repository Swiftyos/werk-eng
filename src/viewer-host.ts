import {solverRequest} from './solver-runner.ts';
import {loadSolverStudies} from './solver-studies.ts';
import {registerBuildRequests} from './build-requests.ts';
import {loadGuide} from './build-it/load.js';
import type {ModelPart, Workshop} from './ui/build-plan.d.ts';
import {nativeCache} from './native-cache.ts';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import type {HostModContext} from './types/werk.d.ts';
import {
  collectElectronicsSummary,
  findProjectRoot,
  convertKicadPcbToGlb,
  type ParsedKicadPcb,
} from './kicad-pcb-glb.ts';
import {
  getWorkspaceProjectRoots,
  isPathWithin,
  resolveWorkspace,
  scanWorkspaceProjects,
} from './workspace-projects.ts';

// Private display inventory, not the fabrication capability or slicer profile.
export function readWorkshop(root: string): Workshop | undefined {
  const file = path.join(root,'.data','workshop.yaml');
  try {
    if (!fs.existsSync(file) || !isPathWithin(fs.realpathSync(root),fs.realpathSync(file))) return;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 65536) return;
    const data: Workshop = JSON.parse(fs.readFileSync(file,'utf8'));
    const text = (s:unknown) => typeof s === 'string' && !!s.trim() && s.length <= 180;
    if (!text(data.printer) || !Array.isArray(data.equipment) || !data.equipment.every(text)
        || !Array.isArray(data.drawers) || !data.drawers.length || data.drawers.length > 6
        || !data.drawers.every(d => text(d.name) && Array.isArray(d.items)
          && d.items.every(item => text(item.name) && (item.eta === undefined || text(item.eta))))
        || data.drawers.flatMap(d => d.items).length > 24) return;
    return data;
  } catch { return; } // A missing or malformed inventory must not block an assembly.
}

interface DiscoveredModel {
  id: string;
  label: string;
  gltfPath: string;
  spinePath: string | null;
  sizeBytes: number;
  relativePath: string;
  priority: number;
}

interface SpineParam {
  key: string;
  value: string;
  unit?: string;
}

interface SpinePort {
  id: string;
  kind?: string;
}

interface SpinePartMeta {
  id: string;
  kind?: string;
  description?: string;
  partNumber?: string;
  material?: string;
  finish?: string;
  color?: string;
  parameters?: SpineParam[];
  ports?: SpinePort[];
}

interface SpineJointMeta {
  id: string;
  name: string;
  value: number;
  unit: string;
}

interface CatalogMaterial {
  id: string;
  name: string;
  aliases: string[];
  densityGCm3?: number;
}

interface ResolvedMaterial {
  id?: string;
  label: string;
  densityGCm3: number;
}

interface ParsedSpine {
  projectName?: string;
  projectDescription?: string;
  defaultLengthUnit?: string;
  defaultMaterial?: ResolvedMaterial;
  materialCatalog?: Record<string, ResolvedMaterial>;
  finishes?: Record<string, string>;
  parts: Record<string, SpinePartMeta>;
  joints?: SpineJointMeta[];
}

let cachedMaterialsCatalog: CatalogMaterial[] | null = null;

function loadMaterialsCatalog(): CatalogMaterial[] {
  if (cachedMaterialsCatalog) return cachedMaterialsCatalog;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(moduleDir, '..', 'backend', 'python', 'eng_core', 'src', 'eng_core', 'data', 'materials.yaml'),
    path.join(process.cwd(), 'backend', 'python', 'eng_core', 'src', 'eng_core', 'data', 'materials.yaml'),
  ];
  let raw = '';
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        raw = fs.readFileSync(c, 'utf8');
        break;
      }
    } catch {
      // continue
    }
  }
  const items: CatalogMaterial[] = [];
  if (!raw) {
    cachedMaterialsCatalog = items;
    return items;
  }
  const lines = raw.split(/\r?\n/);
  let cur: CatalogMaterial | null = null;
  for (const line of lines) {
    const idM = line.match(/^\s{2}-\s+id:\s*(.+)$/);
    if (idM) {
      if (cur) items.push(cur);
      cur = {id: stripYamlQuotes(idM[1]), name: stripYamlQuotes(idM[1]), aliases: []};
      continue;
    }
    if (!cur) continue;
    const nameM = line.match(/^\s{4}name:\s*(.+)$/);
    if (nameM) {
      cur.name = stripYamlQuotes(nameM[1]);
      continue;
    }
    const aliasM = line.match(/^\s{4}aliases:\s*\[(.*)\]\s*$/);
    if (aliasM) {
      cur.aliases = aliasM[1].split(',').map(s => stripYamlQuotes(s)).filter(Boolean);
      continue;
    }
    const densM = line.match(/^\s{6}density:\s*\{[^}]*value:\s*([0-9.]+)[^}]*unit:\s*([^,}]+)\}/);
    if (densM) {
      let val = Number(densM[1]);
      const unit = stripYamlQuotes(densM[2]).toLowerCase();
      if (Number.isFinite(val) && val > 0) {
        if (unit.includes('kg/m')) val = val / 1000;
        cur.densityGCm3 = val;
      }
    }
  }
  if (cur) items.push(cur);
  cachedMaterialsCatalog = items;
  return items;
}

function resolveMaterialFromCatalog(query: string): ResolvedMaterial | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const catalog = loadMaterialsCatalog();
  for (const m of catalog) {
    if (
      m.id.toLowerCase() === q ||
      m.name.toLowerCase() === q ||
      m.aliases.some(a => a.toLowerCase() === q)
    ) {
      return {id: m.id, label: m.name, densityGCm3: m.densityGCm3 ?? 1.0};
    }
  }
  for (const m of catalog) {
    if (
      m.name.toLowerCase().includes(q) ||
      q.includes(m.id.toLowerCase()) ||
      m.aliases.some(a => a.toLowerCase().includes(q) || q.includes(a.toLowerCase()))
    ) {
      return {id: m.id, label: m.name, densityGCm3: m.densityGCm3 ?? 1.0};
    }
  }
  return null;
}

interface CachedBuffer {
  cacheKey: string;
  token: string;
  gltfPath: string;
  mtimeMs: number;
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  parsedPcb?: ParsedKicadPcb;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'runs',
  'evidence',
  '__pycache__',
  '.venv',
  'e2e-smoke',
  'e2e-smoke-2',
]);

// Compare declared inputs, not export timestamps (rebuilding a GLB need not change the design).
function runInputChecker(project: string) {
  const hashes = new Map<string, string>();
  function changed(file: string, expected: unknown): boolean {
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/i.test(expected)) return false;
    const full = path.resolve(project, file);
    if (!full.startsWith(project + path.sep)) return false;
    if (!hashes.has(full)) {
      try {
        if (!fs.realpathSync(full).startsWith(fs.realpathSync(project) + path.sep) || !fs.statSync(full).isFile()) return true;
        hashes.set(full, crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
      } catch { return true; }
    }
    return hashes.get(full) !== expected.toLowerCase();
  }
  return (spine: unknown, sources: unknown) =>
    (fs.existsSync(path.join(project, 'spine.yaml')) && changed('spine.yaml', spine)) ||
    (!!sources && typeof sources === 'object' && Object.entries(sources).some(([file, hash]) => changed(file, hash)));
}

function findNearestSpine(startDir: string, stopRoot?: string): string | null {
  let cur = path.resolve(startDir);
  const rootLimit = stopRoot ? path.resolve(stopRoot) : path.parse(cur).root;
  for (let i = 0; i < 5; i++) {
    const dbCandidate = path.join(cur, '.engbench', 'project.db');
    if (fs.existsSync(dbCandidate) && fs.statSync(dbCandidate).isFile()) {
      return dbCandidate;
    }
    const candidate = path.join(cur, 'spine.yaml');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    if (cur === rootLimit) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function makeModelLabel(relPath: string, spineName?: string): string {
  const parts = relPath.split(path.sep);
  const fileName = parts[parts.length - 1] ?? relPath;
  if (relPath.startsWith(`cad${path.sep}artifacts${path.sep}latest${path.sep}`)) {
    return spineName ? `${spineName} (Latest)` : `Latest (${fileName})`;
  }
  if (parts.includes('states')) {
    const idx = parts.indexOf('states');
    const stateName = parts[idx + 1] ?? 'state';
    return `State: ${stateName} (${fileName})`;
  }
  if (relPath.startsWith(`detailed-D1${path.sep}`)) {
    return `Detailed D1 (${fileName})`;
  }
  if (relPath.startsWith(`media${path.sep}`)) {
    const sub = parts[1] ?? 'media';
    return `Media: ${sub} (${fileName})`;
  }
  return relPath;
}

function scoreModel(relPath: string): number {
  if (/(^|\/)runs_archive\//.test(relPath)) return 100;
  if (/\.sc$/i.test(relPath) && !relPath.includes('/')) return 0;
  const stepPenalty = isStepFile(relPath) ? 20 : 0;
  const baseName = path.basename(relPath).toLowerCase();
  const isRootAssembly = baseName.startsWith('root.') || baseName.startsWith('asm-');
  const partPenalty = isStepFile(relPath) && !isRootAssembly ? 5 : 0;
  let base = 10;
  if (relPath.startsWith(`cad${path.sep}artifacts${path.sep}latest${path.sep}`)) base = 1;
  else if (relPath.startsWith(`detailed-D1${path.sep}cad${path.sep}artifacts${path.sep}latest${path.sep}`)) base = 2;
  else if (relPath.includes(`${path.sep}states${path.sep}`) && relPath.includes(`${path.sep}latest${path.sep}`)) base = 3;
  else if (relPath.includes(`${path.sep}latest${path.sep}`)) base = 4;
  else if (relPath.startsWith(`media${path.sep}`)) base = 5;
  return base + stepPenalty + partPenalty;
}

function discoverModels(inputPath: string): {rootPath: string; models: DiscoveredModel[]} {
  const resolved = path.resolve(inputPath.trim());
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);

  if (stat.isFile()) {
    if (isSupportedModelFile(resolved)) {
      const spinePath = findNearestSpine(path.dirname(resolved));
      const fileName = path.basename(resolved);
      return {
        rootPath: path.dirname(resolved),
        models: [
          {
            id: resolved,
            label: fileName,
            gltfPath: resolved,
            spinePath,
            sizeBytes: stat.size,
            relativePath: fileName,
            priority: 1,
          },
        ],
      };
    }
    if (path.basename(resolved) === 'spine.yaml') {
      return discoverModels(path.dirname(resolved));
    }
    if (path.basename(resolved) === 'project.db' && path.basename(path.dirname(resolved)) === '.engbench') {
      return discoverModels(path.dirname(path.dirname(resolved)));
    }
    throw new Error(`Unsupported file type: ${path.basename(resolved)}. Select a folder, spine.yaml, .sc, .kicad_pcb, .gltf, .glb, or .step/.stp file.`);

  }

  const found: DiscoveredModel[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch {
      return;
    }

    // If inside an `artifacts/` folder that has a `latest/` dir, only scan `latest/`
    const isArtifactsDir = path.basename(dir) === 'artifacts';
    const hasLatest = isArtifactsDir && entries.some(e => e.isDirectory() && e.name === 'latest');

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (hasLatest && entry.name !== 'latest') continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        if (!isSupportedModelFile(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(resolved, fullPath);
        const fstat = fs.statSync(fullPath);
        const spinePath = findNearestSpine(dir, resolved);
        found.push({
          id: relPath,
          label: makeModelLabel(relPath),
          gltfPath: fullPath,
          spinePath,
          sizeBytes: fstat.size,
          relativePath: relPath,
          priority: scoreModel(relPath),
        });
      }
    }
  };

  walk(resolved, 0);
  found.sort((a, b) => a.priority - b.priority || a.relativePath.localeCompare(b.relativePath));
  return {rootPath: resolved, models: found};
}

/**
 * Lightweight parser for SolidCraft spine.yaml extracting project info and per-part
 * material, color, part_number, and description without external YAML dependencies.
 */
function parseSpineSqlite(dbPath: string, revisionId?: string): ParsedSpine {
  const result: ParsedSpine = {parts: {}, joints: []};
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, {readOnly: true});
    const rev = revisionId
      ? db.prepare('SELECT revision_id, project_json FROM revisions WHERE revision_id = ?').get(revisionId) as {revision_id: string; project_json: string} | undefined
      : (db
      .prepare(
        `SELECT r.revision_id, r.project_json
         FROM refs f
         JOIN revisions r ON r.revision_id = f.revision_id
         WHERE f.name = 'refs/heads/main'
         LIMIT 1`,
      )
      .get() as {revision_id?: string; project_json?: string} | undefined)
      ?? (db
        .prepare(
          `SELECT revision_id, project_json
           FROM revisions
           ORDER BY created_at DESC
           LIMIT 1`,
        )
        .get() as {revision_id?: string; project_json?: string} | undefined);
    if (!rev?.revision_id) {
      if (revisionId) throw new Error('Revision not found');
      return result;
    }
    if (rev.project_json) {
      const proj = JSON.parse(rev.project_json) as {name?: unknown; description?: unknown};
      if (typeof proj.name === 'string' && proj.name.trim()) result.projectName = proj.name.trim();
      if (typeof proj.description === 'string' && proj.description.trim()) result.projectDescription = proj.description.trim();
    }
    const rows = db
      .prepare(
        `SELECT rn.node_id, no.payload_json
         FROM revision_nodes rn
         JOIN node_objects no ON no.subtree_hash = rn.subtree_hash
         WHERE rn.revision_id = ?`,
      )
      .all(rev.revision_id) as Array<{node_id: string; payload_json: string}>;
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as {
          kind?: unknown;
          description?: unknown;
          metadata?: Record<string, unknown>;
          parameters?: Record<string, unknown>;
          ports?: Array<{id?: string; kind?: string}>;
          connections?: Array<{id?: string; kind?: string; metadata?: Record<string, unknown>}>;
        };
        const meta = payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {};
        const params = payload.parameters && typeof payload.parameters === 'object' ? payload.parameters : {};
        const entry: ParsedSpine['parts'][string] = {id: row.node_id};
        if (typeof payload.kind === 'string') entry.kind = payload.kind;
        if (typeof payload.description === 'string' && payload.description.trim()) entry.description = payload.description.trim();
        const mat = meta.material ?? params.material;
        if (typeof mat === 'string' && mat.trim()) entry.material = mat.trim();
        if (typeof meta.finish === 'string' && meta.finish.trim()) entry.finish = meta.finish.trim();
        const col = meta.color ?? params.color;
        if (typeof col === 'string' && col.trim()) entry.color = col.trim();
        const pn = meta.part_number ?? meta.partNumber ?? params.part_number;
        if (typeof pn === 'string' && pn.trim()) entry.partNumber = pn.trim();
        const parsedParams: SpineParam[] = [];
        for (const [k, v] of Object.entries(params)) {
          if (v && typeof v === 'object' && 'value' in (v as Record<string, unknown>)) {
            const q = v as {value: unknown; unit?: unknown};
            parsedParams.push({
              key: k,
              value: String(q.value),
              ...(typeof q.unit === 'string' && q.unit ? {unit: q.unit} : {}),
            });
          } else if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') {
            parsedParams.push({key: k, value: String(v)});
          }
        }
        if (parsedParams.length > 0) entry.parameters = parsedParams;
        if (Array.isArray(payload.ports) && payload.ports.length > 0) {
          entry.ports = payload.ports
            .filter(pt => typeof pt?.id === 'string')
            .map(pt => ({id: pt.id!, kind: pt.kind}));
        }
        if (Array.isArray(meta.joints)) {
          for (const j of meta.joints as Array<Record<string, unknown>>) {
            if (typeof j?.name === 'string' || typeof j?.id === 'string') {
              result.joints!.push({
                id: String(j.id ?? j.name),
                name: String(j.name ?? j.id),
                value: Number.isFinite(Number(j.value)) ? Number(j.value) : 0,
                unit: typeof j.unit === 'string' ? j.unit : '°',
              });
            }
          }
        }
        if (Array.isArray(payload.connections)) {
          for (const c of payload.connections) {
            if (typeof c?.id === 'string' && !result.joints!.some(j => j.id === c.id)) {
              const cmeta = c.metadata && typeof c.metadata === 'object' ? c.metadata : {};
              result.joints!.push({
                id: c.id,
                name: typeof cmeta.label === 'string' ? cmeta.label : c.id.replace(/[_-]+/g, ' '),
                value: Number.isFinite(Number(cmeta.angle)) ? Number(cmeta.angle) : 0,
                unit: typeof cmeta.unit === 'string' ? cmeta.unit : '°',
              });
            }
          }
        }
        if (Object.keys(entry).length > 1) {
          result.parts[row.node_id] = entry;
        }
      } catch {
        // skip malformed node payload
      }
    }
    return result;
  } catch (err) {
    if (revisionId) throw err;
    return result;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function archivedModel(dbPath: string, revisionId: string, model: string): string | undefined {
  const db = new DatabaseSync(dbPath, {readOnly: true});
  try {
    const relative = path.relative(path.dirname(path.dirname(dbPath)), model).split(path.sep).join('/');
    const name = path.basename(model);
    const row = db.prepare(
      `SELECT a.blob_sha256 AS hash FROM run_artifacts a JOIN runs r USING(run_id)
       WHERE r.revision_id = ? AND a.logical_path IN (?, ?, ?)
       ORDER BY a.logical_path = ? DESC, a.direction = 'output' DESC, r.created_at DESC LIMIT 1`,
    ).get(revisionId, relative, relative.replace(/^artifacts\/latest\//, ''), name, relative) as {hash: string} | undefined;
    if (!row || !/^[a-f0-9]{64}$/.test(row.hash)) return;
    const file = path.join(path.dirname(dbPath), 'blobs', row.hash.slice(0, 2), row.hash);
    return fs.existsSync(file) ? file : undefined;
  } finally {
    db.close();
  }
}

function parseSpineYaml(spinePath: string): ParsedSpine {
  if (spinePath.endsWith('.db')) {
    return parseSpineSqlite(spinePath);
  }
  const result: ParsedSpine = {parts: {}};
  let raw: string;
  try {
    raw = fs.readFileSync(spinePath, 'utf8');
  } catch {
    return result;
  }

  const lines = raw.split(/\r?\n/);

  // Extract project section
  let inProject = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^project:\s*$/.test(line)) {
      inProject = true;
      continue;
    }
    if (inProject && /^\S/.test(line)) {
      inProject = false;
      break;
    }
    if (!inProject) continue;
    const nameMatch = line.match(/^\s{2}name:\s*(.+)$/);
    if (nameMatch) result.projectName = stripYamlQuotes(nameMatch[1]);
    const unitMatch = line.match(/^\s{2}default_length_unit:\s*(.+)$/);
    if (unitMatch) result.defaultLengthUnit = stripYamlQuotes(unitMatch[1]);
    const descMatch = line.match(/^\s{2}description:\s*(.+)$/);
    if (descMatch) {
      let desc = stripYamlQuotes(descMatch[1]);
      while (i + 1 < lines.length && /^\s{4}\S/.test(lines[i + 1])) {
        i++;
        desc += ' ' + lines[i].trim();
      }
      result.projectDescription = desc;
    }
  }

  // Extract every node with `- id: <id>` and its sibling fields (kind, description, metadata.{material, color, part_number})
  let current: SpinePartMeta | null = null;
  let currentIndent = -1;
  let section: 'none' | 'meta' | 'params' | 'ports' = 'none';
  let sectionIndent = -1;
  let pendingParamKey: string | null = null;
  let pendingParamVal: string | null = null;
  let pendingParamUnit: string | undefined = undefined;
  const flushParam = () => {
    if (current && pendingParamKey && pendingParamVal !== null) {
      if (!current.parameters) current.parameters = [];
      current.parameters.push({key: pendingParamKey, value: pendingParamVal, unit: pendingParamUnit});
    }
    pendingParamKey = null;
    pendingParamVal = null;
    pendingParamUnit = undefined;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const itemMatch = line.match(/^(\s*)-\s+id:\s*([A-Za-z0-9_.:-]+)\s*$/);
    if (itemMatch) {
      const indent = itemMatch[1].length;
      const id = itemMatch[2].trim();
      // Only treat as part/assembly node if followed shortly by `kind:` (skip connections/requirements/ports)
      let kind: string | undefined;
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        const nextLine = lines[j];
        const kindMatch = nextLine.match(/^(\s+)kind:\s*([A-Za-z0-9_-]+)\s*$/);
        if (kindMatch && kindMatch[1].length > indent) {
          kind = kindMatch[2].trim();
          break;
        }
        const nextIndent = nextLine.match(/^(\s*)/)?.[1].length ?? 0;
        if (nextIndent <= indent && nextLine.trim()) break;
      }
      if (kind === 'part' || kind === 'assembly' || kind === 'subassembly') {
        flushParam();
        current = {id, kind};
        result.parts[id] = current;
        currentIndent = indent;
        section = 'none';
        sectionIndent = -1;
      } else if (section === 'ports' && current && indent > sectionIndent) {
        if (!current.ports) current.ports = [];
        current.ports.push({id, kind});
      } else if (current && indent <= currentIndent) {
        flushParam();
        current = null;
        section = 'none';
      }
      continue;
    }

    if (!current) continue;
    const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
    if (indent <= currentIndent) {
      flushParam();
      current = null;
      section = 'none';
      continue;
    }

    // Direct child of node (usually currentIndent + 2)
    if (indent === currentIndent + 2) {
      flushParam();
      section = 'none';
      const descMatch = line.match(/^\s+description:\s*(.+)$/);
      if (descMatch && !current.description) {
        let desc = stripYamlQuotes(descMatch[1]);
        while (i + 1 < lines.length) {
          const next = lines[i + 1];
          const nextIndent = next.match(/^(\s*)/)?.[1].length ?? 0;
          if (nextIndent > indent && next.trim() && !/^\s*[A-Za-z0-9_-]+:/.test(next)) {
            i++;
            desc += ' ' + next.trim();
          } else {
            break;
          }
        }
        current.description = desc;
      } else if (/^\s+material:\s*(.+)$/.test(line)) {
        const matM = line.match(/^\s+material:\s*(.+)$/);
        if (matM) current.material = stripYamlQuotes(matM[1]);
      } else if (/^\s+metadata:\s*$/.test(line)) {
        section = 'meta';
        sectionIndent = indent;
      } else if (/^\s+parameters:\s*$/.test(line)) {
        section = 'params';
        sectionIndent = indent;
      } else if (/^\s+ports:\s*$/.test(line)) {
        section = 'ports';
        sectionIndent = indent;
      }
      continue;
    }

    if (section === 'meta' && indent > sectionIndent) {
      const matMatch = line.match(/^\s+material:\s*(.+)$/);
      if (matMatch) current.material = stripYamlQuotes(matMatch[1]);
      const finishMatch = line.match(/^\s+finish:\s*(.+)$/);
      if (finishMatch) current.finish = stripYamlQuotes(finishMatch[1]);
      const colorMatch = line.match(/^\s+color:\s*(.+)$/);
      if (colorMatch) current.color = stripYamlQuotes(colorMatch[1]);
      const pnMatch = line.match(/^\s+part_number:\s*(.+)$/);
      if (pnMatch) current.partNumber = stripYamlQuotes(pnMatch[1]);
    } else if (section === 'params' && indent > sectionIndent) {
      if (indent === sectionIndent + 2) {
        flushParam();
        const kv = line.match(/^\s+([A-Za-z0-9_-]+):\s*(.*)$/);
        if (kv) {
          const key = kv[1];
          const rest = kv[2].trim();
          if (rest) {
            if (!current.parameters) current.parameters = [];
            current.parameters.push({key, value: stripYamlQuotes(rest)});
          } else {
            pendingParamKey = key;
          }
        }
      } else if (pendingParamKey && indent > sectionIndent + 2) {
        const valM = line.match(/^\s+value:\s*(.+)$/);
        if (valM) pendingParamVal = stripYamlQuotes(valM[1]);
        const unitM = line.match(/^\s+unit:\s*(.+)$/);
        if (unitM) pendingParamUnit = stripYamlQuotes(unitM[1]);
      }
    }
  }
  flushParam();

  return result;
}

function stripYamlQuotes(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Converts a self-contained .gltf with a single embedded base64 buffer into a binary .glb
 * so transfer is ~25% smaller and Three.js GLTFLoader parses binary directly.
 */
function maybeConvertGltfToGlb(
  rawBytes: Buffer,
  fileName: string,
): {buffer: Buffer; mimeType: string; fileName: string} {
  if (!fileName.toLowerCase().endsWith('.gltf')) {
    return {buffer: rawBytes, mimeType: 'model/gltf-binary', fileName};
  }
  try {
    const json = JSON.parse(rawBytes.toString('utf8')) as {
      buffers?: Array<{uri?: string; byteLength?: number}>;
      images?: Array<{uri?: string}>;
    };
    const buffers = json.buffers;
    if (!Array.isArray(buffers) || buffers.length !== 1) {
      return {buffer: rawBytes, mimeType: 'model/gltf+json', fileName};
    }
    const uri = buffers[0]?.uri;
    const prefix = 'data:application/octet-stream;base64,';
    if (typeof uri !== 'string' || !uri.startsWith(prefix)) {
      return {buffer: rawBytes, mimeType: 'model/gltf+json', fileName};
    }
    // Reject external image URIs
    if (Array.isArray(json.images) && json.images.some(img => img?.uri && !img.uri.startsWith('data:'))) {
      return {buffer: rawBytes, mimeType: 'model/gltf+json', fileName};
    }

    const binBuf = Buffer.from(uri.slice(prefix.length), 'base64');
    delete buffers[0].uri;
    buffers[0].byteLength = binBuf.length;

    const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
    const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
    const binPad = (4 - (binBuf.length % 4)) % 4;
    const jsonChunkLen = jsonBuf.length + jsonPad;
    const binChunkLen = binBuf.length + binPad;
    const totalLen = 12 + 8 + jsonChunkLen + 8 + binChunkLen;

    const glb = Buffer.alloc(totalLen);
    // Header: magic "glTF", version 2, totalLength
    glb.writeUInt32LE(0x46546c67, 0);
    glb.writeUInt32LE(2, 4);
    glb.writeUInt32LE(totalLen, 8);

    // JSON chunk
    let offset = 12;
    glb.writeUInt32LE(jsonChunkLen, offset);
    glb.writeUInt32LE(0x4e4f534a, offset + 4);
    offset += 8;
    jsonBuf.copy(glb, offset);
    offset += jsonBuf.length;
    for (let i = 0; i < jsonPad; i++) glb[offset++] = 0x20;

    // BIN chunk
    glb.writeUInt32LE(binChunkLen, offset);
    glb.writeUInt32LE(0x004e4942, offset + 4);
    offset += 8;
    binBuf.copy(glb, offset);
    offset += binBuf.length;
    for (let i = 0; i < binPad; i++) glb[offset++] = 0x00;

    return {
      buffer: glb,
      mimeType: 'model/gltf-binary',
      fileName: fileName.replace(/\.gltf$/i, '.glb'),
    };
  } catch {
    return {buffer: rawBytes, mimeType: 'model/gltf+json', fileName};
  }
}


let occtPromise: Promise<any> | null = null;
function getOcct(): Promise<any> {
  if (!occtPromise) {
    const req = createRequire(import.meta.url);
    const modPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'occt', 'occt-import-js.js');
    const factory = req(modPath);
    occtPromise = Promise.resolve(factory());
  }
  return occtPromise;
}

function isStepFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.step' || ext === '.stp';
}

function isKicadPcbFile(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.kicad_pcb';
}

function isSupportedModelFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return (
    ext === '.sc' ||
    ext === '.gltf' ||
    ext === '.glb' ||
    ext === '.step' ||
    ext === '.stp' ||
    ext === '.kicad_pcb'
  );
}

interface OcctNode {
  name?: string;
  meshes?: number[];
  children?: OcctNode[];
}

interface OcctMesh {
  name?: string;
  color?: [number, number, number];
  attributes?: {
    position?: {array: number[] | Float32Array};
    normal?: {array: number[] | Float32Array};
  };
  index?: {array: number[] | Uint32Array};
}

/**
 * Tessellates a STEP (.step / .stp) file via occt-import-js (OpenCASCADE WASM)
 * and packs it into a glTF 2.0 binary (.glb) buffer in meters (Z-up) with
 * per-part node names and AP214/AP242 colors preserved.
 */
async function convertStepToGlb(
  rawBytes: Buffer,
  fileName: string,
): Promise<{buffer: Buffer; mimeType: string; fileName: string}> {
  const occt = await getOcct();
  const result = occt.ReadStepFile(new Uint8Array(rawBytes), {
    linearUnit: 'meter',
    linearDeflectionType: 'bounding_box_ratio',
    linearDeflection: 0.002,
    angularDeflection: 0.5,
  }) as {success: boolean; meshes: OcctMesh[]; root?: OcctNode};

  if (!result || !result.success || !Array.isArray(result.meshes) || result.meshes.length === 0) {
    throw new Error(`Could not tessellate STEP file "${fileName}" (no valid solid/surface geometry found).`);
  }

  const baseName = fileName.replace(/\.(step|stp)$/i, '');
  const parts: Array<{name: string; meshIndices: number[]}> = [];
  const usedNames = new Map<string, number>();
  const referencedMeshes = new Set<number>();

  const uniqueName = (raw: string): string => {
    const clean = (raw || baseName || 'part').trim() || 'part';
    const count = usedNames.get(clean) ?? 0;
    usedNames.set(clean, count + 1);
    return count === 0 ? clean : `${clean}_${count + 1}`;
  };

  const collectLeafParts = (node: OcctNode | undefined, ancestorName: string) => {
    if (!node) return;
    const nodeName = (node.name || '').trim() || ancestorName;
    const ownMeshes = Array.isArray(node.meshes) ? node.meshes : [];
    const children = Array.isArray(node.children) ? node.children : [];

    if (ownMeshes.length > 0) {
      const valid = ownMeshes.filter(idx => idx >= 0 && idx < result.meshes.length);
      if (valid.length > 0) {
        valid.forEach(idx => referencedMeshes.add(idx));
        parts.push({name: uniqueName(nodeName || baseName), meshIndices: valid});
      }
    }
    for (const child of children) {
      collectLeafParts(child, nodeName);
    }
  };

  collectLeafParts(result.root, '');

  for (let i = 0; i < result.meshes.length; i++) {
    if (!referencedMeshes.has(i)) {
      const m = result.meshes[i];
      parts.push({
        name: uniqueName(m?.name || (result.meshes.length === 1 ? baseName : `${baseName}_${i + 1}`)),
        meshIndices: [i],
      });
    }
  }

  const binChunks: Buffer[] = [];
  let binByteOffset = 0;

  const bufferViews: Array<{buffer: number; byteOffset: number; byteLength: number; target?: number}> = [];
  const accessors: Array<{
    bufferView: number;
    componentType: number;
    count: number;
    type: string;
    min?: number[];
    max?: number[];
  }> = [];
  const materials: Array<{
    name: string;
    pbrMetallicRoughness: {
      baseColorFactor: [number, number, number, number];
      metallicFactor: number;
      roughnessFactor: number;
    };
  }> = [];
  const materialKeyToIdx = new Map<string, number>();

  const getMaterialIndex = (rgb?: [number, number, number]): number => {
    const r = rgb && Number.isFinite(rgb[0]) ? Math.min(1, Math.max(0, rgb[0])) : 0.72;
    const g = rgb && Number.isFinite(rgb[1]) ? Math.min(1, Math.max(0, rgb[1])) : 0.75;
    const b = rgb && Number.isFinite(rgb[2]) ? Math.min(1, Math.max(0, rgb[2])) : 0.79;
    const key = `${r.toFixed(3)},${g.toFixed(3)},${b.toFixed(3)}`;
    const existing = materialKeyToIdx.get(key);
    if (existing !== undefined) return existing;
    const idx = materials.length;
    materials.push({
      name: `step_mat_${idx}`,
      pbrMetallicRoughness: {
        baseColorFactor: [r, g, b, 1],
        metallicFactor: 0.15,
        roughnessFactor: 0.52,
      },
    });
    materialKeyToIdx.set(key, idx);
    return idx;
  };

  const pushChunk = (buf: Buffer, target?: number): number => {
    const pad = (4 - (binByteOffset % 4)) % 4;
    if (pad > 0) {
      binChunks.push(Buffer.alloc(pad));
      binByteOffset += pad;
    }
    const viewIdx = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: binByteOffset,
      byteLength: buf.length,
      ...(target ? {target} : {}),
    });
    binChunks.push(buf);
    binByteOffset += buf.length;
    return viewIdx;
  };

  const gltfMeshes: Array<{name: string; primitives: Array<Record<string, unknown>>}> = [];
  const gltfNodes: Array<{name: string; mesh: number; extras: {partId: string}}> = [];

  for (const part of parts) {
    const primitives: Array<Record<string, unknown>> = [];

    for (const meshIdx of part.meshIndices) {
      const m = result.meshes[meshIdx];
      const posRaw = m?.attributes?.position?.array;
      const idxRaw = m?.index?.array;
      if (!posRaw || posRaw.length < 9 || !idxRaw || idxRaw.length < 3) continue;

      const posArr = posRaw instanceof Float32Array ? posRaw : Float32Array.from(posRaw);
      const vertCount = Math.floor(posArr.length / 3);
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < vertCount * 3; i += 3) {
        const x = posArr[i], y = posArr[i + 1], z = posArr[i + 2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }

      const posBuf = Buffer.from(posArr.buffer, posArr.byteOffset, vertCount * 3 * 4);
      const posView = pushChunk(posBuf, 34962);
      const posAccessor = accessors.length;
      accessors.push({
        bufferView: posView,
        componentType: 5126,
        count: vertCount,
        type: 'VEC3',
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      });

      const attrs: Record<string, number> = {POSITION: posAccessor};

      const normRaw = m?.attributes?.normal?.array;
      if (normRaw && normRaw.length === vertCount * 3) {
        const normArr = normRaw instanceof Float32Array ? normRaw : Float32Array.from(normRaw);
        const normBuf = Buffer.from(normArr.buffer, normArr.byteOffset, vertCount * 3 * 4);
        const normView = pushChunk(normBuf, 34962);
        const normAccessor = accessors.length;
        accessors.push({
          bufferView: normView,
          componentType: 5126,
          count: vertCount,
          type: 'VEC3',
        });
        attrs.NORMAL = normAccessor;
      }

      const idxArr = idxRaw instanceof Uint32Array ? idxRaw : Uint32Array.from(idxRaw);
      const idxBuf = Buffer.from(idxArr.buffer, idxArr.byteOffset, idxArr.length * 4);
      const idxView = pushChunk(idxBuf, 34963);
      const idxAccessor = accessors.length;
      accessors.push({
        bufferView: idxView,
        componentType: 5125,
        count: idxArr.length,
        type: 'SCALAR',
      });

      primitives.push({
        attributes: attrs,
        indices: idxAccessor,
        material: getMaterialIndex(m.color),
        mode: 4,
      });
    }

    if (primitives.length === 0) continue;
    const gltfMeshIdx = gltfMeshes.length;
    gltfMeshes.push({name: part.name, primitives});
    gltfNodes.push({
      name: part.name,
      mesh: gltfMeshIdx,
      extras: {partId: part.name},
    });
  }

  if (gltfNodes.length === 0) {
    throw new Error(`STEP file "${fileName}" produced no renderable triangles.`);
  }

  const binBuf = Buffer.concat(binChunks);
  const gltfJson = {
    asset: {version: '2.0', generator: '3D Build STEP Importer (occt-import-js)'},
    scene: 0,
    scenes: [{name: baseName, nodes: gltfNodes.map((_, i) => i)}],
    nodes: gltfNodes,
    meshes: gltfMeshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{byteLength: binBuf.length}],
  };

  const jsonBuf = Buffer.from(JSON.stringify(gltfJson), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  const binPad = (4 - (binBuf.length % 4)) % 4;
  const jsonChunkLen = jsonBuf.length + jsonPad;
  const binChunkLen = binBuf.length + binPad;
  const totalLen = 12 + 8 + jsonChunkLen + 8 + binChunkLen;

  const glb = Buffer.alloc(totalLen);
  glb.writeUInt32LE(0x46546c67, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(totalLen, 8);

  let offset = 12;
  glb.writeUInt32LE(jsonChunkLen, offset);
  glb.writeUInt32LE(0x4e4f534a, offset + 4);
  offset += 8;
  jsonBuf.copy(glb, offset);
  offset += jsonBuf.length;
  for (let i = 0; i < jsonPad; i++) glb[offset++] = 0x20;

  glb.writeUInt32LE(binChunkLen, offset);
  glb.writeUInt32LE(0x004e4942, offset + 4);
  offset += 8;
  binBuf.copy(glb, offset);
  offset += binBuf.length;
  for (let i = 0; i < binPad; i++) glb[offset++] = 0x00;

  return {
    buffer: glb,
    mimeType: 'model/gltf-binary',
    fileName: `${baseName}.glb`,
  };
}

export function resolveReviewRef(ctx: HostModContext, workspaceId: string, id: unknown) {
  if (typeof id !== 'string' || !/^[a-f0-9]{12}$/i.test(id)) return {error: 'Invalid 3D reference ID.'};
  return ctx.storage.forWorkspace(workspaceId).get('review:' + id.toLowerCase()) ??
    {error: '3D reference not found in this workspace.'};
}

function simulationPrompt(data: {model?: string; references: {adapter: string; label: string; reason: string}[]}, text: string, id: string) {
  const {adapter, label, reason} = data.references[0];
  const clean = (value: string) => value.replace(/[^\p{L}\p{N} ._()+-]/gu, ' ').trim().slice(0, 96);
  const name = clean(path.parse(data.model || '').name.replace(/[_-]+/g, ' ')) || 'the selected model';
  const study = adapter === 'electromagnetics' ? 'EM field simulation' : clean(label) || 'simulation';
  const action = reason === 'Results out of date' ? 'Rerun' : 'Run';
  return `@Werk ${action} the **${study}** for **${name}**. ${text.trim()}\n\n3D ref ${id}`;
}

function reviewSummary(data: {references?: unknown}) {
  if (!Array.isArray(data?.references) || !data.references.length) throw Error('Missing 3D references.');
  const labels = new Set<string>();
  const part = (point: {part?: unknown; id?: unknown}) => {
    const name = point?.part || point?.id;
    if (typeof name !== 'string') throw Error('Invalid part reference.');
    const tag = name.trim().replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 64);
    if (tag) labels.add('@' + tag);
  };
  for (const ref of data.references) {
    if (typeof ref?.measurement === 'string') {
      part(ref.from);
      part(ref.to);
      labels.add(ref.measurement.replace(/[^\w. ·-]/g, '').slice(0, 64));
    } else part(ref);
  }
  const visible = [...labels].slice(0, 6);
  if (labels.size > 6) visible.push('+' + (labels.size - 6) + ' more');
  return visible.join('  ');
}

export function registerViewerHost(ctx: HostModContext): () => void {
  const builds = nativeCache();
  const bufferCache = new Map<string, CachedBuffer>();
  const cacheByPath = new Map<string, CachedBuffer>();

  const evictIfNeeded = () => {
    if (bufferCache.size <= 3) return;
    const oldestKey = bufferCache.keys().next().value;
    if (!oldestKey) return;
    const entry = bufferCache.get(oldestKey);
    bufferCache.delete(oldestKey);
    if (entry) cacheByPath.delete(entry.cacheKey);
  };

  ctx.ui.registerArtifact({
    id: 'viewer',
    title: '3D Build',
    description:
      'Interactive 3D CAD & Electronics viewer for SolidCraft, KiCad PCBs, glTF, GLB, and STEP assemblies',
    icon: 'box',
    when: 'always',
    filePatterns: ['.sc', '.gltf', '.glb', '.step', '.stp', '.kicad_pcb', 'spine.yaml'],
    htmlFile: 'dist/ui/viewer.html',
  });

  ctx.ui.registerCommand({
    id: 'open-3d-build',
    title: 'Open 3D Build',
    subtitle: 'Inspect a SolidCraft, glTF, GLB, STEP assembly, or KiCad PCB in a 3D Build artifact tab',
    icon: 'box',
    group: '3D Build',
    run: async context => {
      await ctx.ui.openArtifact('viewer', {
        title: '3D Build',
        ...(context.threadId ? {params: {sourceThreadId: context.threadId}} : {}),
        split: true,
      });
    },
  });

  ctx.rpc.handle('viewer.sendComment', async payload => {
    const {threadId, sourceThreadId, fallbackThreadId, workspaceId, draftChat, text, references} =
      (payload ?? {}) as Record<string, unknown>;
    if (typeof text !== 'string' || !text.trim() || text.length > 4000 ||
        typeof references !== 'string' || !references || references.length > 16000) {
      return {queued: false, error: 'Check the comment and its references before sending.'};
    }
    // A handled RPC error must not count toward Werk's mod auto-disable threshold.
    let target: string | undefined;
    try {
      const workspace = typeof workspaceId === 'string' && workspaceId.trim() || undefined;
      const threads = ctx.workspace.threads(workspace).filter(t => !workspace || t.workspaceId === workspace);
      const associated = [threadId, sourceThreadId, fallbackThreadId].find((id): id is string =>
        typeof id === 'string' && threads.some(t => t.id === id));
      target = associated;
      const data = JSON.parse(references);
      const summary = reviewSummary(data);
      const id = crypto.createHash('sha256').update(references).digest('hex').slice(0, 12);
      const prompt = data.kind === 'simulation'
        ? simulationPrompt(data, text, id)
        : '@Werk ' + text.trim() + '\n\n' + summary + '  ·  3D ref ' + id;
      const save = (workspaceId: string) => ctx.storage.forWorkspace(workspaceId).set('review:' + id, data);
      // An unsent Chat tab is a composer, not a thread that can receive delivery.
      if (!target && draftChat === true && workspace) {
        save(workspace);
        await ctx.threads.draft({workspaceId: workspace, prompt});
        return {queued: false, drafted: true, status: 'Draft ready. Press Send in Chat.'};
      }
      let created = false;
      if (!target) {
        // Werk doesn't expose open-tab state in the workspace list. Never infer a
        // destination from recency, or silently create a chat when one may exist.
        if (!workspace) return {queued: false, error: 'Open a workspace to choose a chat.'};
        const options = threads.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 49).map(t => ({
          value: t.id, label: (t.title.trim() || 'Untitled chat').slice(0, 100),
          description: [t.running ? 'Running' : '', t.branch, t.id.slice(0, 8)].filter(Boolean).join(' · ').slice(0, 120),
        }));
        const choice = options.length ? await ctx.ui.pick({
          title: 'Send 3D comment to…',
          message: 'Choose the chat to use for this viewer.',
          options: [...options, {value: 'new-chat', label: 'Open a new 3D Build review chat'}],
        }) : 'new-chat';
        if (!choice) return {queued: false, error: 'Not sent. Your comment is still here.'};
        if (choice === 'new-chat') {
          target = (await ctx.threads.create({title: '3D Build review', workspaceId: workspace})).id;
          created = true;
        } else if (options.some(t => t.value === choice)) target = choice;
        else return {queued: false, error: 'Choose a chat in this workspace.'};
      }
      const destination = workspace || threads.find(t => t.id === target)?.workspaceId;
      if (!destination) return {queued: false, error: 'No workspace for this chat.'};
      save(destination);
      // Werk returns null for immediate dispatch and an ID for queued messages.
      const receipt = ctx.bots.deliver(target, {text: prompt});
      const title = threads.find(t => t.id === target)?.title || (created ? '3D Build review' : 'Werk');
      const status = receipt === null ? 'Sent to ' + title : 'Queued in ' + title;
      if (created) {
        try {
          await ctx.ui.openThread(target);
        } catch {
          return {queued: true, threadId: target, status: status + '. Open it from the sidebar.'};
        }
      }
      return {queued: true, threadId: target, status};
    } catch (error) {
      return {queued: false, threadId: target, error: error instanceof Error ? error.message : String(error)};
    }
  });

  ctx.rpc.handle('open.viewer', async payload => {
    const input = (payload && typeof payload === 'object' ? payload : {}) as {
      path?: string;
      filePath?: string;
      sourceThreadId?: string;
      workspaceId?: string;
      workspacePath?: string;
      title?: string;
      split?: boolean;
      mode?: string;
      tryTask?: string;
      tryEnvironment?: string;
      tryProfile?: string;
    };
    const target = (input.filePath || input.path || '').trim();
    const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
    const workspacePath = typeof input.workspacePath === 'string' ? input.workspacePath.trim() : '';
    const title =
      (typeof input.title === 'string' && input.title.trim()) ||
      (target ? `3D Build — ${path.basename(target)}` : '3D Build');
    const params: Record<string, string> = {};
    if (target) params.filePath = target;
    if (input.mode==='try') {
      params.mode='try';
      for (const key of ['tryTask','tryEnvironment','tryProfile'] as const) {
        if (typeof input[key]==='string') params[key]=input[key].trim().slice(0,240);
      }
    }
    if (typeof input.sourceThreadId === 'string') params.sourceThreadId = input.sourceThreadId;
    if (workspaceId) params.workspaceId = workspaceId;
    if (workspacePath) params.workspacePath = workspacePath;
    await ctx.ui.openArtifact('viewer', {
      title,
      split: input.split !== false,
      ...(target ? {instanceKey: params.mode==='try' ? JSON.stringify([target,params.tryTask,params.tryEnvironment,params.tryProfile]) : target} : {}),
      ...(Object.keys(params).length ? {params} : {}),
    });
    return {ok: true};
  });

  ctx.rpc.handle('solidcraft.getPrefs', async () => {
    return {
      keptCube: Boolean(ctx.storage.get<boolean>('prefs:keptCube')),
      savedViews: ctx.storage.get<unknown[]>('prefs:savedViews') ?? [],
      floorGridStepMm: ctx.storage.get<number>('prefs:floorGridStepMm') ?? 100,
      upAxis: ctx.storage.get<string>('prefs:upAxis') ?? 'Z',
      units: ctx.storage.get<string>('prefs:units') ?? 'metric',
      controlPreset: ctx.storage.get<string>('prefs:controlPreset') ?? 'default',
    };
  });

  ctx.rpc.handle('solidcraft.savePrefs', async payload => {
    const input = (payload && typeof payload === 'object' ? payload : {}) as {
      keptCube?: boolean;
      savedViews?: unknown[];
      floorGridStepMm?: number;
      upAxis?: string;
      units?: string;
      controlPreset?: string;
    };
    if (typeof input.keptCube === 'boolean') {
      ctx.storage.set('prefs:keptCube', input.keptCube);
    }
    if (Array.isArray(input.savedViews)) {
      ctx.storage.set('prefs:savedViews', input.savedViews.slice(0, 24));
    }
    if (typeof input.floorGridStepMm === 'number') {
      ctx.storage.set('prefs:floorGridStepMm', input.floorGridStepMm);
    }
    if (input.upAxis === 'Y' || input.upAxis === 'Z') {
      ctx.storage.set('prefs:upAxis', input.upAxis);
    }
    if (input.units === 'metric' || input.units === 'imperial') {
      ctx.storage.set('prefs:units', input.units);
    }
    if (typeof input.controlPreset === 'string') {
      ctx.storage.set('prefs:controlPreset', input.controlPreset);
    }
    return {ok: true};
  });

  ctx.rpc.handle('solidcraft.discover', async payload => {
    const input = (payload && typeof payload === 'object' ? payload : {}) as {
      path?: string;
      projectPath?: string;
      workspaceId?: string;
      workspacePath?: string;
    };
    const workspace = resolveWorkspace(ctx, {
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
    });
    const wsStorage = workspace.id ? ctx.storage.forWorkspace(workspace.id) : ctx.storage;
    const {roots} = getWorkspaceProjectRoots(ctx, workspace);
    const storedSelected = wsStorage.get<string>('selectedProject') || null;
    const scan = await scanWorkspaceProjects(roots, {selectedProject: storedSelected});
    const projects = scan.projects;

    const explicitPath = input.path?.trim() || '';
    const requestedProject = input.projectPath?.trim() || '';
    const defaultPath = ctx.settings.get<string>('defaultPath', workspace.id || undefined)?.trim() || '';

    let targetPath = '';
    let selectedProjectPath: string | null = null;

    if (explicitPath) {
      targetPath = explicitPath;
      const matchedProject = projects.find(p => isPathWithin(p.path, explicitPath));
      if (matchedProject) {
        selectedProjectPath = matchedProject.path;
        wsStorage.set('selectedProject', matchedProject.path);
      }
    } else if (requestedProject) {
      targetPath = requestedProject;
      const matchedProject = projects.find(p => p.path === path.resolve(requestedProject));
      if (matchedProject) {
        selectedProjectPath = matchedProject.path;
        wsStorage.set('selectedProject', matchedProject.path);
      }
    } else {
      const validStored = storedSelected && projects.find(p => p.path === storedSelected);
      if (validStored) {
        selectedProjectPath = validStored.path;
        targetPath = validStored.path;
      } else if (projects.length > 0) {
        const preferredProject = projects.find(p => p.modelCount > 0) || projects[0];
        selectedProjectPath = preferredProject.path;
        targetPath = preferredProject.path;
        wsStorage.set('selectedProject', preferredProject.path);
      } else if (defaultPath) {
        targetPath = defaultPath;
      } else {
        targetPath = workspace.dirs[0] || scan.roots[0] || '';
      }
    }

    let rootPath = targetPath;
    let models: DiscoveredModel[] = [];
    if (targetPath && fs.existsSync(targetPath)) {
      const discovered = discoverModels(targetPath);
      rootPath = discovered.rootPath;
      models = discovered.models;
    }

    const lastModelId = wsStorage.get<string>(`lastModel:${rootPath}`);
    const selectedModelId =
      models.find(m => m.id === lastModelId)?.id ?? models[0]?.id ?? null;

    return {
      workspace: {
        id: workspace.id,
        name: workspace.name,
        dirs: workspace.dirs,
      },
      projects: projects.map(p => ({
        ...p,
        selected: p.path === selectedProjectPath,
      })),
      selectedProjectPath,
      inputPath: targetPath,
      rootPath,
      models,
      selectedModelId,
    };
  });

  ctx.rpc.handle('solidcraft.saveCopy', async payload => {
    const {gltfPath, revision, edit, step} = payload as {
      gltfPath: string; revision: string; edit?: Parameters<typeof builds.save>[2]; step?: boolean;
    };
    return builds.save(path.resolve(gltfPath), revision, edit, step);
  });

  ctx.rpc.handle('solidcraft.prepare', async payload => {
    const input = (payload && typeof payload === 'object' ? payload : {}) as {
      gltfPath?: string;
      spinePath?: string | null;
      rootPath?: string;
      modelId?: string;
      revisionId?: string;
      workspaceId?: string;
    };
    if (!input.gltfPath || typeof input.gltfPath !== 'string') {
      throw new Error('Missing gltfPath');
    }
    const gltfPath = path.resolve(input.gltfPath);
    if (!fs.existsSync(gltfPath)) {
      throw new Error(`Model file not found: ${gltfPath}`);
    }
    if (input.rootPath && input.modelId) {
      const wsStorage = input.workspaceId ? ctx.storage.forWorkspace(input.workspaceId) : ctx.storage;
      wsStorage.set(`lastModel:${input.rootPath}`, input.modelId);
    }

    const spinePath = input.spinePath || findNearestSpine(path.dirname(gltfPath));
    const revisionId = input.revisionId;
    if (revisionId && !spinePath?.endsWith('.db')) throw new Error('Missing revision database');
    const spine: ParsedSpine = revisionId && spinePath ? parseSpineSqlite(spinePath, revisionId)
      : spinePath ? parseSpineYaml(spinePath) : {parts: {}};
    const archive = revisionId && spinePath ? archivedModel(spinePath, revisionId, gltfPath) : undefined;
    const source = archive ?? gltfPath;
    const cacheKey = archive ? gltfPath + ':' + archive : gltfPath;
    const stat = fs.statSync(source);
    const built = /\.sc$/i.test(gltfPath) ? await builds.prepare(gltfPath) : undefined;
    const native = built?.native;
    let cached = cacheByPath.get(cacheKey);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || (built && built.buffer !== cached.buffer)) {
      const rawBytes = built?.buffer ?? fs.readFileSync(source);
      const baseName = path.basename(gltfPath);
      let parsedPcb: ParsedKicadPcb | undefined;
      let converted: {buffer: Buffer; mimeType: string; fileName: string};
      if (built) {
        converted = {buffer: built.buffer, mimeType: 'model/gltf-binary', fileName: path.parse(baseName).name + '.glb'};
      } else if (isKicadPcbFile(gltfPath)) {
        const occt = await getOcct().catch(() => null);
        const res = await convertKicadPcbToGlb(rawBytes, baseName, {
          occt,
          pcbPath: gltfPath,
        });
        parsedPcb = res.parsed;
        converted = res;
      } else if (isStepFile(gltfPath)) {
        converted = await convertStepToGlb(rawBytes, baseName);
      } else {
        converted = maybeConvertGltfToGlb(rawBytes, baseName);
      }
      const token = crypto.randomBytes(12).toString('hex');
      if (cached) bufferCache.delete(cached.token);
      cached = {
        cacheKey,
        token,
        gltfPath,
        mtimeMs: stat.mtimeMs,
        buffer: converted.buffer,
        mimeType: converted.mimeType,
        fileName: converted.fileName,
        parsedPcb,
      };
      bufferCache.set(token, cached);
      cacheByPath.set(cacheKey, cached);
      evictIfNeeded();
    }

    const matCatalogMap: Record<string, ResolvedMaterial> = {};
    for (const m of loadMaterialsCatalog()) {
      matCatalogMap[m.id.toLowerCase()] = {id: m.id, label: m.name, densityGCm3: m.densityGCm3 ?? 1.0};
    }
    spine.materialCatalog = matCatalogMap;
    // Resolve project defaultMaterial from spine.yaml or latest FEA run (never hardcoded PETG)
    const simProjectRoot = spinePath
      ? (spinePath.endsWith('.db') ? path.dirname(path.dirname(spinePath)) : path.dirname(spinePath))
      : path.dirname(gltfPath);
    // Viewer-only data, kept out of the engineering revision and FEA inputs.
    const finishFile = path.parse(gltfPath).name + '.finishes.json';
    for (const dir of new Set([path.dirname(gltfPath), simProjectRoot])) {
      const file = path.join(dir, finishFile);
      if (!fs.existsSync(file)) continue;
      try {
        const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!rules || typeof rules !== 'object' || Array.isArray(rules) ||
            !Object.values(rules).every(value => typeof value === 'string')) {
          throw new Error('Expected a map from part IDs or prefixes to finish names');
        }
        spine.finishes = rules;
        break;
      } catch (error) {
        ctx.log.warn('Invalid visual finishes', {file, error: String(error)});
      }
    }
    if (native) {
      // Only attach project facts to exact identities. Don't inherit an assembly's
      // first material, solver material, or unrelated connections across bodies.
      const parts: ParsedSpine['parts'] = {};
      for (const body of native.bodies) {
        const features = native.features.filter(f => f.bodyIds.length === 1 && f.bodyIds[0] === body.id);
        const aliases = [body.id, body.name, ...features.map(f => 'feature:' + f.id)];
        const matches = aliases.filter(id => Object.hasOwn(spine.parts, id));
        const part = matches.length === 1 ? spine.parts[matches[0]] : undefined;
        if (matches.length > 1) native.warnings.push('Ambiguous project metadata: ' + body.name);
        parts[body.id] = {finish: body.finish, ...part, id: body.id};
        const rules = spine.finishes;
        if (rules) {
          const key = aliases.find(id => Object.hasOwn(rules, id)) ?? Object.keys(rules)
            .filter(k => k.endsWith('*') && aliases.slice(0, 2).some(id => id.startsWith(k.slice(0, -1))))
            .sort((a, b) => b.length - a.length)[0];
          if (key) rules[body.id] = rules[key];
        }
        body.finish = rules?.[body.id] ?? part?.finish ?? body.finish;
      }
      spine.parts = parts;
      spine.defaultLengthUnit = native.units;
      delete spine.joints;
    }
    let firstPartMat = Object.values(spine.parts).find(p => p.material)?.material;
    if (!native && !firstPartMat && spinePath?.endsWith('.db')) {
      const yamlFallback = path.join(simProjectRoot, 'spine.yaml');
      if (fs.existsSync(yamlFallback)) {
        const yamlSpine = parseSpineYaml(yamlFallback);
        firstPartMat = Object.values(yamlSpine.parts).find(p => p.material)?.material;
      }
    }
    if (native) {
      delete spine.defaultMaterial;
    } else if (firstPartMat) {
      spine.defaultMaterial = resolveMaterialFromCatalog(firstPartMat) || {label: firstPartMat, densityGCm3: 1.0};
    } else {
      const runsDir = path.join(simProjectRoot, 'runs');
      try {
        if (fs.existsSync(runsDir)) {
          const runDirs = fs.readdirSync(runsDir).sort().reverse();
          for (const d of runDirs) {
            const fp = path.join(runsDir, d, 'fea-field.json');
            if (!fs.existsSync(fp)) continue;
            const fdata = JSON.parse(fs.readFileSync(fp, 'utf8'));
            const mname = fdata?.summary?.material_name;
            if (typeof mname === 'string' && mname.trim()) {
              spine.defaultMaterial = resolveMaterialFromCatalog(mname) || {label: mname, densityGCm3: 7.85};
              break;
            }
          }
        }
      } catch {
        // ignore
      }
    }
    const projectRoot = findProjectRoot(gltfPath);
    const electronics = native ? null : collectElectronicsSummary(gltfPath, cached.parsedPcb, projectRoot);

    // Reports may describe inline or custom input. Discover the default source
    // independently of runs and of the viewer's (possibly workspace-wide) selection.
    let wiringProjectPath: string | null = null;
    const harnessPath = path.join(projectRoot, 'electronics', 'harness.yaml');
    try {
      if (fs.lstatSync(harnessPath, {throwIfNoEntry: false})?.isFile()) wiringProjectPath = projectRoot;
    } catch {
      // An inaccessible electronics folder must not block opening a CAD model.
    }

    // Read revisions & recent studies directly from .engbench/project.db if available
    let revisionCount = 1;
    let headRevisionId: string | undefined;
    let revisions: Array<{id: string; message: string; author: string; createdAt: string}> = [];
    let studies: Array<{
      id: string;
      adapter: string;
      label: string;
      status: string;
      verificationStatus: string;
      stale: boolean;
      createdAt: string;
      metrics: Record<string, unknown>;
    }> = [];
    if (spinePath && spinePath.endsWith('.db') && fs.existsSync(spinePath)) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(spinePath, {readOnly: true});
        const head = db.prepare("SELECT revision_id FROM refs WHERE name = 'refs/heads/main'").get() as {revision_id: string} | undefined;
        headRevisionId = head?.revision_id;
        const revRows = db
          .prepare('SELECT revision_id, message, author, created_at FROM revisions ORDER BY created_at DESC, revision_id DESC')
          .all() as Array<{revision_id: string; message: string; author: string; created_at: string}>;
        revisionCount = revRows.length || 1;
        revisions = revRows.map(r => ({
          id: r.revision_id,
          message: r.message,
          author: r.author,
          createdAt: r.created_at,
        }));
        const runRows = db
          .prepare(
            `SELECT run_id, adapter, run_type, status, verification_status, metrics_json, created_at, revision_id, spine_sha256, source_hashes_json
             FROM runs
             WHERE run_type = 'solver'
             ORDER BY created_at DESC
             LIMIT 12`,
          )
          .all() as Array<{
            run_id: string;
            revision_id: string | null;
            spine_sha256: string;
            source_hashes_json: string;
            adapter: string;
            run_type: string;
            status: string;
            verification_status: string;
            metrics_json: string;
            created_at: string;
          }>;
        const seenAdapters = new Set<string>();
        const labelMap: Record<string, string> = {
          geometry_check: 'Interference check',
          fdm_dfm: 'FDM print DFM',
          geometric_dfm: 'Geometric DFM',
          structural_analysis: 'Structural FEA',
          cfd: 'Airflow CFD',
          aerodynamics: 'Aerodynamics',
          robotics_sim: 'Motion study',
          pcb_design: 'KiCad ERC / DRC',
          pcb_dfm: 'PCB DFM',
          wiring_harness: 'Wiring harness',
          circuit_sim: 'SPICE circuit sim',
          rf_network: 'RF network',
          antenna_analysis: 'Antenna sim',
          electromagnetics: 'EM field sim',
        };
        const inputsChanged = runInputChecker(path.dirname(path.dirname(spinePath)));
        for (const r of runRows) {
          if (seenAdapters.has(r.adapter)) continue;
          seenAdapters.add(r.adapter);
          let metrics: Record<string, unknown> = {};
          try {
            metrics = JSON.parse(r.metrics_json || '{}');
          } catch {
            // ignore
          }
          let sources: unknown;
          try { sources = JSON.parse(r.source_hashes_json); } catch { /* legacy run */ }
          const revision = revisionId || headRevisionId;
          studies.push({
            stale: !!(revision && r.revision_id && revision !== r.revision_id) || inputsChanged(r.spine_sha256, sources),
            id: r.run_id,
            adapter: r.adapter,
            label: labelMap[r.adapter] || r.adapter.replace(/[_-]+/g, ' '),
            status: r.status,
            verificationStatus: r.verification_status,
            createdAt: r.created_at,
            metrics,
          });
        }
      } catch {
        // ignore SQLite read errors
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    if (!native && !revisionId) studies.push(...loadSolverStudies(gltfPath, simProjectRoot));
    return {
      native,
      token: cached.token,
      byteLength: cached.buffer.length,
      mimeType: cached.mimeType,
      fileName: cached.fileName,
      mtimeMs: cached.mtimeMs,
      spinePath: spinePath ?? null,
      spine,
      revisionCount,
      revisions,
      headRevisionId,
      currentGeometry: Boolean(revisionId && !archive),
      studies: native ? [] : studies,
      wiringProjectPath,
      wiringFrame: {
        model: path.relative(projectRoot, gltfPath).split(path.sep).join('/'),
        boardCenter: cached.parsedPcb ? [
          cached.parsedPcb.outline.originX + cached.parsedPcb.outline.width / 2,
          cached.parsedPcb.outline.originY + cached.parsedPcb.outline.height / 2,
        ] : undefined,
      },
      electronics,
    };
  });

  registerBuildRequests(ctx, token => bufferCache.get(token)?.gltfPath);
  ctx.rpc.handle('viewer.solverRun', payload => solverRequest(payload, token => bufferCache.get(token)?.gltfPath));

  ctx.rpc.handle('viewer.buildGuide', async payload => {
    const {token, parts} = payload as {token: string; parts: ModelPart[]};
    const cached = bufferCache.get(token);
    if (!cached) throw new Error('Model expired. Reload the model to build a guide.');
    const plan = await loadGuide(cached.gltfPath, parts);
    const {dirs} = resolveWorkspace(ctx, {workspacePath:cached.gltfPath});
    const root = dirs.find(dir => dir !== cached.gltfPath && isPathWithin(dir,cached.gltfPath));
    if (root) plan.workshop = readWorkshop(root);
    return plan;
  });

  ctx.rpc.handle('solidcraft.readChunk', async payload => {
    const input = (payload && typeof payload === 'object' ? payload : {}) as {
      token?: string;
      offset?: number;
      length?: number;
    };
    if (!input.token) throw new Error('Missing buffer token');
    const cached = bufferCache.get(input.token);
    if (!cached) throw new Error('Model buffer expired; reload model');

    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const length = Math.min(
      8 * 1024 * 1024,
      Math.max(64 * 1024, Math.floor(input.length ?? 4 * 1024 * 1024)),
    );
    const end = Math.min(cached.buffer.length, offset + length);
    const slice = cached.buffer.subarray(offset, end);

    return {
      base64: slice.toString('base64'),
      offset,
      byteLength: slice.length,
      totalBytes: cached.buffer.length,
      done: end >= cached.buffer.length,
    };
  });

  ctx.rpc.handle('viewer.listSimulations', async payload => {
    const input = (payload && typeof payload === 'object' ? payload : {}) as {
      projectPath?: string;
    };
    const rawProject = typeof input.projectPath === 'string' ? input.projectPath.trim() : '';
    if (!rawProject) {
      return {projectPath: '', simulations: []};
    }
    const resolvedProject = path.resolve(rawProject);
    const runsDir = path.join(resolvedProject, 'runs');
    if (!fs.existsSync(runsDir) || !fs.statSync(runsDir).isDirectory()) {
      return {projectPath: resolvedProject, simulations: []};
    }

    interface SimulationRunSummary {
      runId: string;
      caseLabel: string;
      caseKey?: string;
      featured: boolean;
      analysisType: 'static' | 'buckling';
      safetyFactor: number | null;
      requiredSafetyFactor: number | null;
      passedMargin: boolean | null;
      peakStressMpa: number | null;
      maxDisplacementMm: number | null;
      createdAt: string;
      fieldPath: string;
      stale: boolean;
    }

    const inputsChanged = runInputChecker(resolvedProject);
    const simulations: SimulationRunSummary[] = [];
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(runsDir, {withFileTypes: true});
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const runDir = path.join(runsDir, entry.name);
      const fieldPath = path.join(runDir, 'fea-field.json');
      if (!fs.existsSync(fieldPath)) continue;
      let fieldStat: fs.Stats;
      try {
        fieldStat = fs.statSync(fieldPath);
        if (!fieldStat.isFile()) continue;
      } catch {
        continue;
      }

      let parsed: Record<string, any>;
      try {
        parsed = JSON.parse(fs.readFileSync(fieldPath, 'utf8'));
      } catch {
        continue;
      }

      const summary = parsed && typeof parsed.summary === 'object' && parsed.summary ? parsed.summary : {};
      let stale = parsed.stale === true || summary.stale === true;
      let createdAt = fieldStat.mtime.toISOString();
      const runJsonPath = path.join(runDir, 'run.json');
      if (fs.existsSync(runJsonPath)) {
        try {
          const runMeta = JSON.parse(fs.readFileSync(runJsonPath, 'utf8')) as Record<string, unknown>;
          stale ||= runMeta.stale === true || runMeta.verification_status === 'stale' || runMeta.status === 'stale' ||
            inputsChanged(runMeta.spine_sha256, runMeta.source_hashes);
          const ts = runMeta.created_at ?? runMeta.createdAt ?? runMeta.finished_at ?? runMeta.started_at;
          if (typeof ts === 'string' && ts.trim()) {
            createdAt = ts.trim();
          }
        } catch {
          // ignore run.json parse errors
        }
      }

      const caseLabel =
        (typeof parsed.case_label === 'string' && parsed.case_label.trim()) ||
        (typeof summary.case_label === 'string' && summary.case_label.trim()) ||
        entry.name;

      const featured =
        typeof parsed.featured === 'boolean'
          ? parsed.featured
          : typeof summary.featured === 'boolean'
            ? summary.featured
            : true;
      const rawCaseKey =
        (typeof parsed.case_key === 'string' && parsed.case_key.trim()) ||
        (typeof summary.case_key === 'string' && summary.case_key.trim()) ||
        '';
      const caseKey = rawCaseKey || undefined;

      simulations.push({
        runId: entry.name,
        stale,
        caseLabel,
        caseKey,
        featured,
        analysisType: summary.analysis_type === 'buckling' ? 'buckling' : 'static',
        safetyFactor: typeof summary.safety_factor === 'number' && Number.isFinite(summary.safety_factor)
          ? summary.safety_factor
          : null,
        requiredSafetyFactor:
          typeof summary.required_safety_factor === 'number' && Number.isFinite(summary.required_safety_factor)
            ? summary.required_safety_factor
            : null,
        passedMargin: typeof summary.passed_margin === 'boolean' ? summary.passed_margin : null,
        peakStressMpa:
          typeof summary.peak_stress_mpa === 'number' && Number.isFinite(summary.peak_stress_mpa)
            ? summary.peak_stress_mpa
            : null,
        maxDisplacementMm:
          typeof summary.max_displacement_mm === 'number' && Number.isFinite(summary.max_displacement_mm)
            ? summary.max_displacement_mm
            : null,
        createdAt,
        fieldPath,
      });
    }

    simulations.sort((a, b) => {
      const ta = Date.parse(a.createdAt) || 0;
      const tb = Date.parse(b.createdAt) || 0;
      if (tb !== ta) return tb - ta;
      return a.runId.localeCompare(b.runId);
    });

    return {projectPath: resolvedProject, simulations};
  });

  ctx.rpc.handle('viewer.checkUpdates', async payload => {
    const input = (payload && typeof payload === 'object' ? payload : {}) as {
      projectPath?: string;
      gltfPath?: string;
    };
    const rawProject = typeof input.projectPath === 'string' ? input.projectPath.trim() : '';
    const resolvedProject = rawProject ? path.resolve(rawProject) : '';
    const rawGltf = typeof input.gltfPath === 'string' ? input.gltfPath.trim() : '';

    let glbMtimeMs: number | null = null;
    if (rawGltf) {
      try {
        const st = fs.statSync(path.resolve(rawGltf));
        if (st.isFile()) {
          glbMtimeMs = st.mtimeMs;
        }
      } catch {
        // fall back to artifacts/latest/*.glb
      }
    }
    if (glbMtimeMs === null && resolvedProject) {
      const latestDir = path.join(resolvedProject, 'artifacts', 'latest');
      try {
        if (fs.existsSync(latestDir) && fs.statSync(latestDir).isDirectory()) {
          let maxMtime: number | null = null;
          for (const entry of fs.readdirSync(latestDir, {withFileTypes: true})) {
            if (!entry.isFile() || !/\.glb$/i.test(entry.name)) continue;
            try {
              const st = fs.statSync(path.join(latestDir, entry.name));
              if (maxMtime === null || st.mtimeMs > maxMtime) {
                maxMtime = st.mtimeMs;
              }
            } catch {
              // ignore individual stat errors
            }
          }
          glbMtimeMs = maxMtime;
        }
      } catch {
        // ignore missing artifacts/latest directory
      }
    }

    let simCount = 0;
    const simParts: string[] = [];
    if (resolvedProject) {
      const runsDir = path.join(resolvedProject, 'runs');
      try {
        if (fs.existsSync(runsDir) && fs.statSync(runsDir).isDirectory()) {
          const entries = fs.readdirSync(runsDir, {withFileTypes: true});
          for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
            const fieldPath = path.join(runsDir, entry.name, 'fea-field.json');
            try {
              const st = fs.statSync(fieldPath);
              if (st.isFile()) {
                simCount += 1;
                simParts.push(`${entry.name}:${Math.floor(st.mtimeMs)}`);
              }
            } catch {
              // no fea-field.json in this run
            }
          }
        }
      } catch {
        // ignore runs directory read errors
      }
    }
    simParts.sort();
    return {
      glbMtimeMs,
      simSignature: simParts.join(','),
      simCount,
    };
  });

  ctx.rpc.handle('viewer.loadSimulationField', async payload => {
    const input = (payload && typeof payload === 'object' ? payload : {}) as {
      projectPath?: string;
      runId?: string;
    };
    const rawProject = typeof input.projectPath === 'string' ? input.projectPath.trim() : '';
    const rawRunId = typeof input.runId === 'string' ? input.runId.trim() : '';
    if (!rawProject || !rawRunId) {
      throw new Error('Missing projectPath or runId');
    }
    if (
      rawRunId === '.' ||
      rawRunId === '..' ||
      rawRunId.includes('/') ||
      rawRunId.includes('\\') ||
      rawRunId.includes('..')
    ) {
      throw new Error('Invalid simulation runId');
    }
    const runsDir = path.resolve(rawProject, 'runs');
    const fieldPath = path.resolve(runsDir, rawRunId, 'fea-field.json');
    if (!isPathWithin(runsDir, fieldPath)) {
      throw new Error('Simulation field path escapes project runs directory');
    }
    if (!fs.existsSync(fieldPath) || !fs.statSync(fieldPath).isFile()) {
      throw new Error(`Simulation field not found for run: ${rawRunId}`);
    }
    return JSON.parse(fs.readFileSync(fieldPath, 'utf8'));
  });

  ctx.log.info('3D Build viewer registered');
  return () => {
    bufferCache.clear();
    cacheByPath.clear();
  };
}
