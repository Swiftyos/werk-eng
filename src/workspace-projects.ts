import fs from 'node:fs';
import {readdir, readFile, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {HostModContext, ModWorkspaceDir, ModWorkspaceInfo} from './types/werk.d.ts';

export interface ResolvedWorkspace {
  id: string;
  name: string;
  dirs: string[];
  allWorkspaces: ModWorkspaceInfo[];
}

export type ProjectMarker = 'sqlite' | 'spine' | 'none';

export interface ProjectDetection {
  initialized: boolean;
  hasDb: boolean;
  hasSpine: boolean;
  marker: ProjectMarker;
}

export interface WorkspaceProjectInfo {
  path: string;
  relativePath: string;
  rootDir: string;
  name: string;
  description?: string;
  modelCount: number;
  hasDb?: boolean;
  hasSpine?: boolean;
  marker?: ProjectMarker;
  selected?: boolean;
}

export interface WorkspaceScanResult {
  projects: WorkspaceProjectInfo[];
  workshops: string[];
  roots: string[];
}

const SKIPPED_SCAN_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.venv',
  '.engbench',
  'venv',
  '__pycache__',
  'node_modules',
  'target',
  'dist',
  'build',
  'runs',
  'evidence',
  'e2e-smoke',
  'e2e-smoke-2',
]);

const MODEL_EXTENSIONS = new Set(['.sc', '.gltf', '.glb', '.step', '.stp', '.kicad_pcb']);

function normalizeDir(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}

function dedupePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of paths) {
    const normalized = normalizeDir(entry);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function isPathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function resolveWorkspace(
  ctx: HostModContext,
  input: {
    workspaceId?: string;
    workspacePath?: string;
    workspaceDirs?: Array<string | ModWorkspaceDir>;
    fallbackWorkspaceId?: string;
  } = {},
): ResolvedWorkspace {
  const allWorkspaces = ctx.workspace.workspaces();
  const requestedId = input.workspaceId?.trim() || '';
  const requestedPath = input.workspacePath?.trim() ? normalizeDir(input.workspacePath) : null;
  const fallbackId = input.fallbackWorkspaceId?.trim() || '';

  let matched: ModWorkspaceInfo | undefined;
  if (requestedId) {
    matched = allWorkspaces.find(w => w.id === requestedId);
  }
  if (!matched && requestedPath) {
    matched = allWorkspaces.find(w =>
      w.dirs.some(dir => {
        const norm = normalizeDir(dir);
        return norm ? isPathWithin(norm, requestedPath) : false;
      }),
    );
  }
  if (!matched && fallbackId) {
    matched = allWorkspaces.find(w => w.id === fallbackId);
  }
  if (!matched) {
    matched = allWorkspaces.find(w => !w.name.endsWith('[bot]') && w.dirs.length > 0) || allWorkspaces[0];
  }

  const extraDirs: string[] = [];
  if (requestedPath) extraDirs.push(requestedPath);
  if (Array.isArray(input.workspaceDirs)) {
    for (const entry of input.workspaceDirs) {
      const dir = typeof entry === 'string' ? entry : entry?.path;
      if (typeof dir === 'string') extraDirs.push(dir);
    }
  }

  const dirs = dedupePaths([...(matched?.dirs || []), ...extraDirs]);

  return {
    id: matched?.id || requestedId || '',
    name: matched?.name || (dirs[0] ? path.basename(dirs[0]) : 'Workspace'),
    dirs,
    allWorkspaces,
  };
}

export function parseRootLines(raw: string): string[] {
  const lines = raw
    .split(/\r?\n/)
    .map(entry => entry.trim())
    .filter(Boolean);
  const roots: string[] = [];
  for (const entry of lines) {
    if (!path.isAbsolute(entry) || entry.includes('\0')) {
      throw new Error('Every project root must be an absolute path: ' + entry);
    }
    const resolved = path.resolve(entry);
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots;
}

export function getWorkspaceProjectRoots(
  ctx: HostModContext,
  workspace: ResolvedWorkspace,
): {roots: string[]; rawProjectRoots: string; hasExplicitRoots: boolean} {
  const wsStorage = workspace.id ? ctx.storage.forWorkspace(workspace.id) : ctx.storage;
  const storedWsRoots = (wsStorage.get<string>('config:projectRoots') || '').trim();
  const settingRoots = (ctx.settings.get<string>('projectRoots', workspace.id || undefined) || '').trim();
  const rawProjectRoots = storedWsRoots || settingRoots;

  if (rawProjectRoots) {
    const parsed = parseRootLines(rawProjectRoots);
    if (parsed.length > 0) {
      return {roots: parsed, rawProjectRoots, hasExplicitRoots: true};
    }
  }

  return {
    roots: dedupePaths(workspace.dirs),
    rawProjectRoots: '',
    hasExplicitRoots: false,
  };
}

export async function existingDirectories(candidates: string[]): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate);
      const info = await stat(resolved);
      if (info.isDirectory() && !seen.has(resolved)) {
        seen.add(resolved);
        out.push(resolved);
      }
    } catch {
      // Ignore missing or unreadable roots
    }
  }
  return out;
}

export async function collectAllSidecarRoots(
  ctx: HostModContext,
  options: {
    backendRoot?: string;
    extraRoots?: string[];
  } = {},
): Promise<string[]> {
  const candidates: string[] = [];
  const allWorkspaces = ctx.workspace.workspaces();
  for (const ws of allWorkspaces) {
    candidates.push(...ws.dirs);
    const wsStored = (ctx.storage.forWorkspace(ws.id).get<string>('config:projectRoots') || '').trim();
    if (wsStored) {
      try {
        candidates.push(...parseRootLines(wsStored));
      } catch {
        // Ignore invalid stored roots during aggregate collection
      }
    }
    const wsSetting = (ctx.settings.get<string>('projectRoots', ws.id) || '').trim();
    if (wsSetting) {
      try {
        candidates.push(...parseRootLines(wsSetting));
      } catch {
        // Ignore invalid setting roots
      }
    }
  }

  const globalStored = (ctx.storage.get<string>('config:projectRoots') || '').trim();
  if (globalStored) {
    try {
      candidates.push(...parseRootLines(globalStored));
    } catch {
      // Ignore invalid global stored roots
    }
  }
  const globalSetting = (ctx.settings.get<string>('projectRoots') || '').trim();
  if (globalSetting) {
    try {
      candidates.push(...parseRootLines(globalSetting));
    } catch {
      // Ignore invalid global setting roots
    }
  }

  if (options.extraRoots?.length) {
    candidates.push(...options.extraRoots);
  }
  if (options.backendRoot) {
    candidates.push(path.join(options.backendRoot, 'examples'));
  }

  return existingDirectories(dedupePaths(candidates));
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function projectDbPath(projectPath: string): string {
  return path.join(projectPath, '.engbench', 'project.db');
}

export function hasProjectStoreSync(projectPath: string): boolean {
  const dbPath = projectDbPath(projectPath);
  try {
    if (fs.existsSync(dbPath) && fs.statSync(dbPath).isFile()) return true;
  } catch {
    // ignore
  }
  const yamlPath = path.join(projectPath, 'spine.yaml');
  try {
    return fs.existsSync(yamlPath) && fs.statSync(yamlPath).isFile();
  } catch {
    return false;
  }
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export function readProjectDbSummary(
  projectPath: string,
): {name: string; description?: string} | null {
  const dbPath = projectDbPath(projectPath);
  if (!fs.existsSync(dbPath)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, {readOnly: true});
    const row = db
      .prepare(
        `SELECT r.project_json
         FROM refs f
         JOIN revisions r ON r.revision_id = f.revision_id
         WHERE f.name = 'refs/heads/main'
         LIMIT 1`,
      )
      .get() as {project_json?: string} | undefined
      ?? (db
        .prepare(
          `SELECT project_json
           FROM revisions
           ORDER BY created_at DESC
           LIMIT 1`,
        )
        .get() as {project_json?: string} | undefined);
    if (!row?.project_json) return null;
    const project = JSON.parse(row.project_json) as {name?: unknown; description?: unknown};
    const name = typeof project.name === 'string' && project.name.trim()
      ? project.name.trim()
      : path.basename(projectPath);
    const description = typeof project.description === 'string' && project.description.trim()
      ? project.description.trim()
      : undefined;
    return {name, description};
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export async function detectProjectAt(directory: string): Promise<ProjectDetection> {
  const [hasDb, hasSpine] = await Promise.all([
    isFile(path.join(directory, '.engbench', 'project.db')),
    isFile(path.join(directory, 'spine.yaml')),
  ]);
  const marker: ProjectMarker = hasDb ? 'sqlite' : hasSpine ? 'spine' : 'none';
  return {
    initialized: hasDb || hasSpine,
    hasDb,
    hasSpine,
    marker,
  };

}

export async function readSpineSummary(
  projectPath: string,
): Promise<{name: string; description?: string}> {
  const dbSummary = readProjectDbSummary(projectPath);
  if (dbSummary) return dbSummary;
  try {
    const source = await readFile(path.join(projectPath, 'spine.yaml'), 'utf8');
    const projectBlock = source.split(/\nroot:/, 1)[0];
    const nameMatch = /^\s{2}name:\s*(.+?)\s*$/m.exec(projectBlock);
    const descMatch = /^\s{2}description:\s*(.+?)\s*$/m.exec(projectBlock);
    const name = nameMatch?.[1] ? stripYamlQuotes(nameMatch[1]) : path.basename(projectPath);
    const rawDesc = descMatch?.[1] ? stripYamlQuotes(descMatch[1]) : '';
    const description = rawDesc && rawDesc !== '>' && rawDesc !== '|' ? rawDesc : undefined;
    return {name: name || path.basename(projectPath), description};
  } catch {
    return {name: path.basename(projectPath)};
  }
}

function countProjectModelsSync(projectDir: string): number {
  let count = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || count >= 100) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch {
      return;
    }
    const isArtifactsDir = path.basename(dir) === 'artifacts';
    const hasLatest = isArtifactsDir && entries.some(e => e.isDirectory() && e.name === 'latest');
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_SCAN_DIRS.has(entry.name)) continue;
        if (hasLatest && entry.name !== 'latest') continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (MODEL_EXTENSIONS.has(ext)) count += 1;
      }
      if (count >= 100) return;
    }
  };
  walk(projectDir, 0);
  return count;
}

export async function scanWorkspaceProjects(
  rootsInput: string[],
  options: {
    selectedProject?: string | null;
    includeModelCounts?: boolean;
  } = {},
): Promise<WorkspaceScanResult> {
  const roots = await existingDirectories(rootsInput);
  const projects: WorkspaceProjectInfo[] = [];
  const seenProjects = new Set<string>();
  const workshops = new Set<string>();
  const visited = new Set<string>();
  let visitedCount = 0;

  async function walk(directory: string, rootDir: string, depth: number): Promise<void> {
    if (visitedCount > 4000 || projects.length >= 200 || workshops.size >= 100) return;
    if (visited.has(directory)) return;
    visited.add(directory);
    visitedCount += 1;
    let entries;
    try {
      entries = await readdir(directory, {withFileTypes: true});
    } catch {
      return;
    }
    const detection = await detectProjectAt(directory);
    if (detection.initialized && !seenProjects.has(directory)) {

      seenProjects.add(directory);
      const summary = await readSpineSummary(directory);
      const rel = path.relative(rootDir, directory) || '.';
      const modelCount = options.includeModelCounts === false ? 0 : countProjectModelsSync(directory);
      projects.push({
        path: directory,
        relativePath: rel,
        rootDir,
        name: summary.name,
        ...(summary.description ? {description: summary.description} : {}),
        modelCount,
        hasDb: detection.hasDb,
        hasSpine: detection.hasSpine,
        marker: detection.marker,
        ...(options.selectedProject ? {selected: directory === options.selectedProject} : {}),
      });
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
      if (path.basename(directory) === 'workshops' || /workshop/i.test(entry.name)) {
        workshops.add(path.join(directory, entry.name));
      }
    }
    if (depth >= 5) return;
    const directories = entries
      .filter(entry => entry.isDirectory() && !SKIPPED_SCAN_DIRS.has(entry.name) && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort();
    for (const name of directories) {
      await walk(path.join(directory, name), rootDir, depth + 1);
      if (projects.length >= 200 || workshops.size >= 100 || visitedCount > 4000) return;
    }
  }

  for (const root of roots) {
    await walk(root, root, 0);
  }
  projects.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  return {
    projects,
    workshops: [...workshops].sort(),
    roots,
  };
}
