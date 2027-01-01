// Run after npm run build.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {inventory, updatePlan} from '../dist/tool-inventory.js';
import {registerToolkitHost} from '../dist/toolkit-host.js';

test('Update all covers seven rows with one shared Gmsh package', () => {
  const base = {available: true, update: true, upgrade: true, installed: '1.0', target: '2.0', latest: '2.0'};
  const plan = updatePlan([
    ...['gmsh','gmsh','mcp','mujoco','scikit-rf'].map(python => ({...base, python, name: python})),
    {...base, blender: true, name: 'Blender'},
    {...base, name: 'pymoo', python: 'pymoo', upgrade: false, target: undefined, latest: '1.1'},
  ]);
  assert.equal(plan.blender, true);
  assert.equal(plan.automatic.length, 6);
  assert.equal(plan.packages.length, 5);
  assert.deepEqual(plan.manual, []);
});

test('bulk updates respect pins, skip missing tools and deduplicate installer targets', () => {
  const base = {available: true, update: true, installed: '1.0', latest: '1.2'};
  const pinned = {...base, name: 'Gmsh', tool: 'python-gmsh', target: '1.1', upgrade: true};
  const plan = updatePlan([pinned, pinned, {...base, name: 'Python', python: 'pymoo'},
    {...base, name: 'Missing', available: false}, {...base, name: 'Desktop'},
    {...base, name: 'Major', python: 'mujoco', latest: '2.0'}, {...pinned, name: 'Pinned', upgrade: false}]);
  assert.deepEqual(plan.installers, ['python-gmsh']);
  assert.deepEqual(plan.packages, ['pymoo==1.2']);
  assert.equal(plan.automatic.length, 2);
  assert.ok(['Desktop', 'Major', 'Pinned'].every(name => plan.manual.includes(name)));
});

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'inventory-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

test('registered tools survive missing metadata; only actionable failures warn', async t => {
  const tools = await inventory(await temp(t), [
    {adapter: 'future_solver', binary_or_package: 'new-engine', available: false},
    {adapter: 'feature_based_dfm', available: false, unavailable_reason: 'Unsupported on darwin/arm64'},
    {adapter: 'cfd', available: true, backend: 'docker', version: 'Docker version 29.6.2', docker_digest: 'sha256:123456abcdef'},
    {adapter: 'structural_analysis', available: true, version: 'This is Version 2.24'},
    {adapter: 'circuit_sim', available: true, version: '** ngspice-47 : Circuit level simulation program'},
  ], false);
  const adapters = tools.filter(t => t.adapter);
  assert.equal(adapters.length, 5);
  assert.deepEqual(adapters.filter(t => t.attention).map(t => t.name), ['new-engine']);
  assert.equal(adapters[1].unsupported, true);
  assert.match(adapters[2].installed, /^sha256:123456/);
  assert.equal(adapters[3].installed, '2.24');
  assert.equal(adapters[4].installed, '47');
});

test('missing backend flags the rail and the windowbar without opening setup', {timeout: 5000}, async t => {
  let rail, pill;
  const rpc = new Map();
  const storage = new Map();
  storage.forWorkspace = () => storage;
  const noop = () => {};
  const warned = Promise.withResolvers();
  const stop = await registerToolkitHost({
    folderPath: await temp(t), storage, emit: noop, log: {warn: noop, info: noop, error: noop},
    tools: {register: noop}, rpc: {handle: (key, fn) => rpc.set(key, fn)},
    workspace: {workspaces: () => [], onEnabledChange: () => noop},
    settings: {get: noop, onChange: () => noop},
    ui: {
      registerCommand: noop, registerWorkspaceMenu: noop,
      registerRailPage: def => { rail = def; return () => { rail = null; }; },
      setStatusPill: (_, def) => { pill = def; if (def.icon === 'triangle-alert') warned.resolve(); },
    },
  });
  t.after(stop);
  await warned.promise;
  assert.equal(rail.badge, '!');
  assert.equal(pill.tone, 'warn');
  assert.equal(pill.rpcMethod, 'open.engineering');
  assert.match(pill.detail, /Backend directory not found/);
});
