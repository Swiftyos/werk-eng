import {execFile} from 'node:child_process';
import {readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';

const exec = promisify(execFile);
export interface Probe {
  adapter: string;
  available?: boolean;
  backend?: string;
  binary_or_package?: string;
  content_path?: string;
  version?: string;
  install_hint?: string;
  unavailable_reason?: string;
  docker_digest?: string;
  docker_image?: string;
}
interface Detail {
  name: string;
  purpose: string;
  tool?: string;
  pin?: string;
  python?: string;
  app?: string;
  cask?: string;
  formula?: string;
  repo?: string;
  builtIn?: boolean;
  link?: string;
}

// Metadata enriches registry entries; it never determines which probes are shown.
const details = new Map<string, Detail>([
  ['circuit_sim', {name: 'ngspice', purpose: 'SPICE circuit simulation', tool: 'ngspice', formula: 'ngspice'}],
  ['structural_analysis', {name: 'CalculiX', purpose: 'Structural FEA', tool: 'calculix', link: 'https://anaconda.org/conda-forge/calculix'}],
  ['cfd', {name: 'OpenFOAM', purpose: 'Fluid dynamics · CFD', tool: 'openfoam', link: 'https://hub.docker.com/r/opencfd/openfoam-default/tags'}],
  ['aerodynamics', {name: 'SU2', purpose: 'Aerodynamics', repo: 'su2code/SU2'}],
  ['antenna_analysis', {name: 'nec2c', purpose: 'Antenna analysis', link: 'https://www.qsl.net/5b4az/'}],
  ['electromagnetics', {name: 'openEMS', purpose: 'Electromagnetic simulation', repo: 'thliebig/openEMS', link: 'https://docs.openems.de/'}],
  ['fdm_dfm', {name: 'PrusaSlicer', purpose: 'FDM print checks', tool: 'prusaslicer', pin: 'PRUSA', app: 'PrusaSlicer', cask: 'prusaslicer'}],
  ['feature_based_dfm', {name: 'Analysis Situs', purpose: 'Feature-based DFM', link: 'https://analysissitus.org/'}],
  ['geometric_dfm', {name: 'CadQuery / OCP', purpose: 'Geometric DFM', python: 'cadquery'}],
  ['geometry_check', {name: 'Geometry checks', purpose: 'Model validation', builtIn: true}],
  ['materials', {name: 'Materials catalog', purpose: 'Material properties', builtIn: true}],
  ['mdo', {name: 'SciPy', purpose: 'Design optimization', python: 'scipy'}],
  ['meshing', {name: 'Gmsh', purpose: 'Mesh generation', tool: 'gmsh', formula: 'gmsh'}],
  ['modeling', {name: 'Blender', purpose: '3D rendering', app: 'Blender', cask: 'blender', link: 'https://www.blender.org/download/'}],
  ['multiphysics', {name: 'Elmer', purpose: 'Multiphysics FEA', repo: 'ElmerCSC/elmerfem'}],
  ['pcb_design', {name: 'KiCad', purpose: 'PCB design', tool: 'kicad', app: 'KiCad/KiCad', cask: 'kicad'}],
  ['pcb_dfm', {name: 'KiBot', purpose: 'PCB manufacturing checks', tool: 'kibot', repo: 'INTI-CMNB/KiBot'}],
  ['rf_network', {name: 'scikit-rf', purpose: 'RF networks', tool: 'scikit-rf', python: 'scikit-rf'}],
  ['robotics_sim', {name: 'MuJoCo', purpose: 'Robot dynamics', python: 'mujoco', pin: 'MUJOCO'}],
  ['standard_parts', {name: 'Standard parts', purpose: 'Part libraries', builtIn: true}],
  ['wiring_harness', {name: 'Wiring harness', purpose: 'Routing and connectivity', builtIn: true}],
  ['workshop_dfm', {name: 'Workshop DFM', purpose: 'Workshop constraints', builtIn: true}],
]);
const extras: Detail[] = [
  {name: 'SolidCraft SDK', purpose: 'Parametric CAD', python: 'solidcraft', tool: 'solidcraft'},
  {name: 'SolidCraft app', purpose: 'Desktop CAD and CLI', app: 'SolidCraft', repo: 'tangency-labs/solidcraft'},
  {name: 'MCP', purpose: 'Tool integration', python: 'mcp', tool: 'mcp'},
  {name: 'Trimesh', purpose: 'Mesh analysis', python: 'trimesh', tool: 'trimesh'},
  {name: 'Python FCL', purpose: 'Collision checks', python: 'python-fcl', tool: 'python-fcl'},
  {name: 'Gmsh Python', purpose: 'Meshing bindings', python: 'gmsh', tool: 'python-gmsh', pin: 'GMSH_PYTHON'},
  {name: 'Meshio', purpose: 'Mesh conversion', python: 'meshio', tool: 'meshio'},
  {name: 'OpenMDAO', purpose: 'Multidisciplinary optimization', python: 'openmdao'},
  {name: 'pymoo', purpose: 'Multi-objective optimization', python: 'pymoo'},
  {name: 'SALib', purpose: 'Sensitivity analysis', python: 'salib'},
];
export const installable = new Set([...details.values(), ...extras].flatMap(d => d.tool ? [d.tool] : []));

export function updatePlan(tools: Awaited<ReturnType<typeof inventory>>) {
  let blender = false;
  const installers = new Set<string>();
  const packages = new Set<string>();
  const automatic: string[] = [];
  const manual: string[] = [];
  for (const t of tools) {
    if (!t.update || !t.available || t.unsupported) continue;
    if (t.blender && t.upgrade) {
      blender = true;
      automatic.push(t.name + ' → ' + t.target);
      if (!newer(t.target, t.latest)) continue;
    } else if (t.python && ['gmsh', 'mcp', 'scikit-rf', 'mujoco'].includes(t.python) && t.upgrade && t.target) {
      const pkg = t.python + '==' + t.target;
      if (!packages.has(pkg)) automatic.push(t.name + ' → ' + t.target);
      packages.add(pkg);
      if (!newer(t.target, t.latest)) continue;
    } else if (t.tool && t.upgrade && installable.has(t.tool)) {
      if (!installers.has(t.tool)) automatic.push(t.name + ' → ' + t.target);
      installers.add(t.tool);
      if (!newer(t.target, t.latest)) continue;
    } else if (t.python && !t.tool && !t.target && t.latest && newer(t.installed, t.latest)
      && t.installed?.split('.')[0] === t.latest.split('.')[0]) {
      // Package names come from the registry. uv also enforces the project's constraints.
      packages.add(t.python + '==' + t.latest);
      automatic.push(t.name + ' → ' + t.latest);
      continue;
    }
    manual.push(t.name);
  }
  return {blender, installers: [...installers], packages: [...packages], automatic, manual};
}

function releaseSource(d: Detail) {
  if (d.python) return `https://pypi.org/pypi/${d.python}/json`;
  if (d.cask) return `https://formulae.brew.sh/api/cask/${d.cask}.json`;
  if (d.formula) return `https://formulae.brew.sh/api/formula/${d.formula}.json`;
  if (d.repo) return `https://api.github.com/repos/${d.repo}/releases/latest`;
  if (d.tool === 'calculix') return 'https://api.anaconda.org/package/conda-forge/calculix';
}

async function latestVersion(url: string) {
  try {
    const response = await fetch(url, {signal: AbortSignal.timeout(7500)});
    if (!response.ok) return;
    const data = await response.json() as {tag_name?: string; latest_version?: string; version?: string;
      info?: {version?: string}; versions?: {stable?: string}};
    const version = data.info?.version ?? data.tag_name ?? data.latest_version ?? data.versions?.stable ?? data.version;
    return version?.replace(/^(?:release-|v)/i, '').split(',')[0].slice(0, 40);
  } catch { return undefined; }
}

function newer(current?: string, candidate?: string) {
  if (!current || !candidate || !/^\d+(\.\d+)*$/.test(candidate)) return false;
  const parts = current.match(/^\d+(?:\.\d+)*/)?.[0].split('.').map(Number);
  if (!parts) return false;
  const next = candidate.split('.').map(Number);
  for (let i = 0; i < Math.max(parts.length, next.length); i++) {
    const delta = (next[i] || 0) - (parts[i] || 0);
    if (delta) return delta > 0;
  }
  return false;
}

// Share release lookups across simultaneous startup, rail and manual checks.
const releases = new Map<string, string>();
const checking = new Map<string, Promise<string | undefined>>();
function release(url: string, refresh: boolean) {
  const pending = checking.get(url);
  if (pending) return pending;
  if (!refresh) return releases.get(url);
  const lookup = latestVersion(url).then(version => {
    if (version) releases.set(url, version);
    return releases.get(url);
  }).finally(() => checking.delete(url));
  checking.set(url, lookup);
  return lookup;
}

export async function inventory(root: string, probes: Probe[] | undefined, online: boolean) {
  const lib = path.join(root, '.venv', 'lib');
  const python = (await readdir(lib).catch(() => [])).find(dir => /^python\d+\.\d+$/.test(dir));
  const packages = await readdir(path.join(lib, python || '', 'site-packages')).catch(() => [] as string[]);
  const blenderPin = process.platform === 'darwin' && process.arch === 'arm64'
    ? (await readFile(path.join(root, 'scripts/update_blender.py'), 'utf8').catch(() => '')).match(/^VERSION = "([\d.]+)"/m)?.[1]
    : undefined;
  const installer = await readFile(path.join(root, 'scripts/install_engineering_tools.py'), 'utf8').catch(() => '');
  async function entry(d: Detail, probe?: Probe) {
    // uv may put its own Gmsh executable ahead of Homebrew in the bridge PATH.
    if (probe?.adapter === 'meshing' && probe.content_path?.includes('/.venv/bin/')) {
      d = {name: 'Gmsh', purpose: 'Mesh generation', python: 'gmsh', pin: 'GMSH_PYTHON', tool: 'python-gmsh'};
    }
    if (probe?.adapter === 'circuit_sim' && /xyce/i.test(probe.binary_or_package || '')) {
      d = {name: 'Xyce', purpose: d.purpose, link: 'https://xyce.sandia.gov/'};
    }
    if (probe?.adapter === 'fdm_dfm' && /orca/i.test(probe.binary_or_package || '')) {
      d = {name: 'OrcaSlicer', purpose: d.purpose, repo: 'OrcaSlicer/OrcaSlicer'};
    }
    const pin = d.pin ?? d.tool?.replaceAll('-', '_').toUpperCase();
    const blender = d.app === 'Blender' && Boolean(blenderPin);
    const target = blender ? blenderPin : pin && installer.match(new RegExp('^' + pin + '_VERSION = "([^"]+)"', 'm'))?.[1];
    const docker = probe?.backend === 'docker';
    const binary = probe?.binary_or_package || '';
    const digest = (probe?.docker_digest || binary || probe?.docker_image || '').match(/sha256:([a-f0-9]{12,64})/i)?.[1];
    const raw = probe?.version?.split('\n')[0].slice(0, 100);
    let installed = raw?.match(/\d+(?:\.\d+)+(?:-git)?/)?.[0] || raw?.match(/ngspice-(\d+)/)?.[1] || raw;
    if (docker) installed = digest ? `sha256:${digest.slice(0, 8)}` : undefined;
    else if (d.python) {
      const prefix = d.python.replaceAll('-', '_') + '-';
      installed = packages.find(file => file.toLowerCase().startsWith(prefix) && file.endsWith('.dist-info'))?.slice(prefix.length, -10);
    } else if (d.app && process.platform === 'darwin' && !installed) {
      installed = await exec('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw',
        `/Applications/${d.app}.app/Contents/Info.plist`], {timeout: 2000})
        .then(({stdout}) => stdout.match(/\d+(?:\.\d+)+/)?.[0]).catch(() => undefined);
    }
    const source = !docker && releaseSource(d);
    const link = d.link || (d.repo ? `https://github.com/${d.repo}/releases` : d.python ? `https://pypi.org/project/${d.python}/`
      : d.cask ? `https://formulae.brew.sh/cask/${d.cask}` : d.formula ? `https://formulae.brew.sh/formula/${d.formula}` : undefined);
    const unsupported = probe?.available === false && /unsupported on|not supported on/i.test(probe.unavailable_reason || '');
    const attention = !unsupported && (probe ? !probe.available : !installed);
    const latest = source ? await release(source, online) : undefined;
    const available = probe ? probe.available : Boolean(installed);
    const upgrade = newer(installed, target);
    const update = available === true && (upgrade || newer(installed, latest));
    return {blender, python: d.python, attention, unsupported, update, upgrade, name: d.name, purpose: d.purpose, adapter: probe?.adapter, installed, target,
      method: docker ? 'Docker' : d.builtIn ? 'Built-in' : d.python ? 'Python' : 'Native',
      available, binary: binary.slice(0, 140),
      note: (probe?.unavailable_reason || probe?.install_hint || '').slice(0, 450),
      tool: installer.includes('"--tool"') ? d.tool : undefined, link, tracked: Boolean(source),
      latest};
  }
  const registered = probes ?? Array.from(details.keys(), adapter => ({adapter} as Probe));
  return Promise.all([
    ...registered.map(probe => entry(details.get(probe.adapter) ?? {
      name: probe.binary_or_package || probe.adapter, purpose: probe.adapter.replaceAll('_', ' '),
    }, probe)),
    ...extras.map(d => entry(d)),
  ]);
}
