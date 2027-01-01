import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const labels = {heat: 'Heat', aero: 'Aerodynamics', control: 'Flight control', electronics: 'Electronics', rf: 'RF link'};

// Read-only saved results, not adapter jobs. Never execute a project script on model load.
export function loadSolverStudies(model: string, project: string) {
  const sidecar = model.replace(/\.glb$/i, '.studies.json');
  if (sidecar === model || !fs.existsSync(sidecar)) return [];
  const root = path.resolve(project, '../..');
  const prefix = path.relative(root, project) + '/';
  const read = (file: string, max: number) => {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > max || fs.realpathSync(file) !== file) throw Error('Invalid study file');
    return fs.readFileSync(file);
  };
  try {
    const bytes = read(sidecar, 2_000_000);
    const data = JSON.parse(bytes.toString());
    if (data.version !== 2 || typeof data.runId !== 'string' || !/^\d{8}T\d{12}Z$/.test(data.runId) || !prefix.startsWith('projects/') || !model.startsWith(project + '/') ||
        typeof data.createdAt !== 'string' || !Number.isFinite(Date.parse(data.createdAt))) return [];
    const files = Object.entries(data.inputs);
    let stale = !data.inputs[path.relative(root, model)] || !data.inputs[prefix+'spine.yaml'] || files.length > 64;
    try {
      const archive = path.join(project, 'studies/evidence', data.runId);
      stale ||= !bytes.equals(read(path.join(archive,'results.json'),2_000_000)) ||
        JSON.stringify(data.inputs) !== JSON.stringify(JSON.parse(read(path.join(archive,'inputs.json'),100_000).toString()));
      stale ||= files.some(([name, expected]) => {
        if (name.split('/').includes('..') || !(name.startsWith(prefix) || /^backend\/(rust|python)\//.test(name))) return true;
        return createHash('sha256').update(read(path.join(root, name), 16_000_000)).digest('hex') !== expected;
      });
    } catch { stale = true; }
    return Object.entries(labels).flatMap(([key, label]) => {
      const result = data.studies[key];
      if (!result) return [];
      const invalid = !Array.isArray(result.inputs) || !result.inputs.length ||
        result.inputs.some((name: string) => !Object.hasOwn(data.inputs, name));
      const outdated = stale || invalid;
      return [{id: 'solver:'+key, adapter: 'solver_plot', label, createdAt: data.createdAt,
        status: outdated ? 'stale' : 'succeeded', verificationStatus: 'unverified', stale: outdated,
        metrics: outdated ? {} : {result}}];
    });
  } catch { return []; }
}
