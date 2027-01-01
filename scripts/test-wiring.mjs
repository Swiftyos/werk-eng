// Run after npm run build and (cd backend && uv sync --all-packages).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import mod from '../dist/host.js';

test('open the bench, edit a physical route and re-inspect through the agent tool', {
  skip: !fs.existsSync('backend/.venv/bin/python'),
}, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'wiring-test-')));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.cpSync('projects/wiring_demo', dir, {recursive: true});
  const rpc = new Map(), tools = new Map(), storage = new Map();
  storage.forWorkspace = () => storage;
  const noop = () => {};
  await mod.onStart({folderPath: process.cwd(), storage, log: console, emit: noop, extendThreadPrompt: () => noop,
    settings: {get: noop, onChange: () => noop},
    rpc: {handle: (name, fn) => rpc.set(name, fn)}, tools: {register: spec => tools.set(spec.name, spec)},
    workspace: {workspaces: () => [{id: 'test', name: 'Test', dirs: [dir]}], onEnabledChange: () => noop},
    ui: new Proxy({}, {get: () => noop}),
  });
  t.after(() => mod.onStop());
  const model = await rpc.get('solidcraft.prepare')({gltfPath: join(dir, 'bench.gltf')});
  assert.equal(model.wiringProjectPath, dir);
  assert.equal(model.wiringFrame.model, 'bench.gltf');
  const edit = (action, patch) => rpc.get('wiringEdit')({projectPath: dir, action, patch});
  const {physical, revision} = await edit('inspect');
  assert.equal(physical.routes.length, 6);
  assert.deepEqual(physical.issues, []);
  assert.ok(tools.size <= 25);
  const context = {workspaceId: 'test', workspaceDirs: [dir]};
  await assert.rejects(tools.get('engbench_inspect').run({projectPath: dir, wiringAction: 'update'}, context), /engbench_run/);
  await tools.get('engbench_run').run({projectPath: dir, adapter: 'physical_wiring',
    parameters: {action: 'update', patch: {id: 'P', color: 'purple'}}}, context);
  await assert.rejects(rpc.get('wiringEdit')({projectPath: dir, action: 'update',
    patch: {id: 'P', color: 'orange'}, expectedRevision: revision}), /Harness changed/);
  const result = await tools.get('engbench_inspect').run({projectPath: dir, wiringAction: 'validate'}, context);
  assert.equal(result.physical.routes[0].color, 'purple');
});
