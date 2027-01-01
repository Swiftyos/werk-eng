// Run after npm run build, with Node 22.21+ and SolidCraft installed on macOS.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerViewerHost} from '../dist/viewer-host.js';

const cli = '/Applications/SolidCraft.app/Contents/MacOS/solidcraft-cli';
const rack = 'projects/power_rack/runs_archive/20261231T170835752282Z-ecca4a4e/geometry/power_rack_frame/power_rack_frame.sc';
function host(dir) {
  const rpc = new Map();
  const storage = new Map();
  storage.forWorkspace = () => storage;
  registerViewerHost({rpc: {handle: (k, v) => rpc.set(k, v)}, storage, settings: new Map(), log: console,
    workspace: {workspaces: () => [{id: 'test', name: 'Test', dirs: [dir]}]},
    ui: {registerCommand() {}, registerArtifact(a) { assert(a.filePatterns.includes('.sc')); }}});
  return (key, args) => rpc.get(`solidcraft.${key}`)(args);
}
function temp(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'sc-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
test('native identity, copy edits, suppression, STEP, project bindings and cache refresh', {skip: !fs.existsSync(cli)}, async t => {
  const dir = temp(t);
  const call = host(dir);
  const file = join(dir, 'design.sc');
  const prepare = (gltfPath = file) => call('prepare', {gltfPath});
  const commands = [
    {command: 'parameters.add', params: {name: 'span', expression: '42 mm'}},
    {command: 'solid.box', params: {body_name: 'Plate', length: 'span', width: 24, height: 8, operation: 'new'}},
    {command: 'solid.cylinder', params: {body_name: 'Axle', radius: 6, height: 24, base: [60,12,0], operation: 'new'}},
  ];
  execFileSync(cli, ['run', '-', '--save', file, '--quiet'], {cwd: dir, input: JSON.stringify({commands})});
  const original = fs.readFileSync(file);
  fs.writeFileSync(join(dir, 'spine.yaml'), 'project:\n  name: Demo\nnodes:\n  - id: Plate\n    kind: part\n    metadata:\n      material: aluminum\n      finish: satin-paint\n    source:\n      script: generator.py\n');
  fs.writeFileSync(join(dir, 'generator.py'), 'open("EXECUTED", "w").close()');
  const scan = await call('discover', {path: dir, workspaceId: 'test'});
  assert.equal(scan.models[0].gltfPath, file);
  const a = await prepare();
  assert.equal(a.native.cacheHit, false);
  assert.equal(a.native.units, 'mm');
  assert.equal(a.spine.parts['body:Plate'].material, 'aluminum');
  assert.equal(a.spine.parts['body:Axle'].material, undefined);
  assert.equal(a.spine.joints, undefined);
  assert.equal(a.spine.defaultMaterial, undefined);
  fs.writeFileSync(join(dir, 'design.finishes.json'), '{"Plate":"brushed-metal"}');
  const b = await prepare();
  assert.equal(b.native.cacheHit, true);
  assert.equal(b.spine.finishes['body:Plate'], 'brushed-metal');
  assert.equal(b.spine.parts['body:Plate'].material, 'aluminum');
  const glb = Buffer.from((await call('readChunk', {token: b.token})).base64, 'base64');
  const scene = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
  assert.deepEqual(scene.nodes.filter(n => n.mesh != null).map(n => n.extras.partId), ['body:Plate','body:Axle']);
  assert.equal(scene.accessors[0].max[0], 42);
  const save = args => call('saveCopy', {gltfPath: file, revision: a.native.revision, ...args});
  await assert.rejects(save({edit: {id: '1', key: 'script', value: 'x'}}));
  const edited = await save({edit: {id: 'param:span', key: 'expression', value: '49 mm'}});
  const rebuilt = await prepare(edited.path);
  assert.equal(rebuilt.native.features[0].parameters[0].value, '49 mm');
  const changed = Buffer.from((await call('readChunk', {token: rebuilt.token})).base64, 'base64');
  assert.equal(JSON.parse(changed.toString('utf8', 20, 20 + changed.readUInt32LE(12))).accessors[0].max[0], 49);
  const suppressed = await save({edit: {id: '2', value: true}});
  assert.equal((await prepare(suppressed.path)).native.features.find(f => f.id === '2').suppressed, true);
  const step = await save({step: true});
  assert.equal((await prepare(step.path)).mimeType, 'model/gltf-binary');
  assert.deepEqual(fs.readFileSync(file), original);
  assert(!fs.existsSync(join(dir, 'EXECUTED')));
  fs.mkdirSync(join(dir, '.engbench'));
  const db = new DatabaseSync(join(dir, '.engbench/project.db'));
  db.exec(`CREATE TABLE refs AS SELECT 'refs/heads/main' name, 'a' revision_id;
    CREATE TABLE revisions AS SELECT 'a' revision_id, '{}' project_json;
    CREATE TABLE revision_nodes AS SELECT 'a' revision_id, 'feature:2' node_id, 'b' subtree_hash;
    CREATE TABLE node_objects AS SELECT 'b' subtree_hash, '{"kind":"part","metadata":{"material":"steel"}}' payload_json;`);
  db.close();
  assert.equal((await prepare()).spine.parts['body:Axle'].material, 'steel');
  const {mtime} = fs.statSync(file);
  fs.copyFileSync(suppressed.path, file);
  fs.utimesSync(file, mtime, mtime);
  assert.notEqual((await prepare()).native.revision, a.native.revision);
  await assert.rejects(save({step:true}), /changed/);
  for (const data of ['invalid', 'PK\x03\x04corrupt']) {
    fs.writeFileSync(file, data);
    await assert.rejects(prepare());
  }
  fs.copyFileSync(rack, file);
  const archive = await prepare();
  assert.equal(archive.native.features.length, 91);
  assert.equal(archive.native.bodies.length, 1);
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(rack));
});

test('GLB, glTF and PCB still prepare without native runtime', async t => {
  const dir = temp(t);
  const call = host(dir);
  for (const source of ['projects/power_rack/artifacts/latest/power_rack.glb', 'projects/sat_rx_usbc/electronics/sat_rx_usbc.kicad_pcb', 'sample.gltf']) {
    const gltfPath = join(dir, source.split('/').pop());
    if (source === 'sample.gltf') fs.writeFileSync(gltfPath, '{"asset":{"version":"2.0"},"scenes":[{}]}');
    else fs.copyFileSync(source, gltfPath);
    const result = await call('prepare', {gltfPath});
    assert(result.byteLength > 0);
    assert.equal(result.native, undefined);
    if (source.endsWith('.kicad_pcb')) assert(result.electronics?.pcb);
  }
});
