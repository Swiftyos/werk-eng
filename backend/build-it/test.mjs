import test from 'node:test';
import assert from 'node:assert/strict';
import {compileGuide} from '../../dist/build-it/index.js';

const parts = [
  {id: 'cap', center: [0, 4, 0], size: [2, 1, 2]},
  {id: 'base', center: [0, 0, 0], size: [6, 4, 6]},
  {id: 'pin', center: [0, 3, 0], size: [1, 2, 1]},
];
const note = {title: 'Check', instruction: 'Verify fit.'};
const insert = {type: 'insert', part: 'pin'};
const guide = step => ({version: 1, steps: [{...note, ...step}]});

test('missing guide: illustrative bottom-up placement with complete final view', () => {
  const p = compileGuide(parts);
  assert.ok(p.generated);
  assert.deepEqual(p.steps.filter(s => s.section === 'Illustrative placement').flatMap(s => s.tracks.map(t => t.id)), ['base', 'pin', 'cap']);
  assert.ok(p.steps.every(s => !s.warning));
  assert.deepEqual(p.steps.at(-1).visible, ['base', 'pin', 'cap']);
  assert.equal(parts[0].id, 'cap');
});

test('inventory, preparation, sequence, rotation and removal snapshots', () => {
  const p = compileGuide(parts, {version: 1, initial: ['base'], prep: [note], supplies: ['Epoxy'],
    parts: [{id: 'pin', quantity: 3, material: 'Steel', process: 'Buy'}],
    steps: [{...note, duration: 6, mode: 'sequence', actions: [insert,
      {type: 'rotate', part: 'cap', degrees: -90, axis: [2, 0, 0]}]},
      {...note, actions: [{type: 'remove', part: 'pin', to: [3, 0, 0]}]}, note]});
  assert.equal(p.generated, false);
  assert.match(p.shopping, /3 × pin.*Buy.*Steel/);
  assert.match(p.shopping, /Epoxy/);
  assert.match(p.bom, /"pin","pin","3","Buy","Steel"/);
  assert.equal(p.steps[0].section, 'Preparation');
  assert.deepEqual(p.steps[0].visible, ['base']);
  assert.equal(p.steps[1].duration, 6);
  assert.deepEqual(p.steps[1].tracks.map(t => [t.start, t.end]), [[0, .5], [.5, 1]]);
  assert.deepEqual(p.steps[1].tracks[1].axis, [1, 0, 0]);
  assert.equal(p.steps[1].tracks[1].degrees, -90);
  assert.deepEqual(p.steps[2].visible, ['base', 'pin', 'cap']);
  assert.deepEqual(p.steps[3].visible, ['base', 'cap']);
  for (const a of p.parts) for (const b of p.parts) if (a !== b) {
    assert.ok([0, 2].some(i => Math.abs(a.center[i] + a.trayOffset[i] - b.center[i] - b.trayOffset[i]) > (a.size[i] + b.size[i]) / 2));
  }
});

test('categories separate identical processes in trays, list and BOM', () => {
  const plan = compileGuide([...parts, {...parts[0], id: 'radio'}], {...guide(), parts: [
    {id: 'radio', category: 'electronics', process: 'Buy'},
    {id: 'pin', category: 'hardware', process: 'Buy', quantity: 2},
    {id: 'base', category: 'fabricated', process: 'Mill'},
    {id: 'cap', category: 'printable'},
  ]});
  assert.deepEqual(plan.parts.map(p => p.group), ['Printable parts','Electronics','Fabricated parts','Standard hardware']);
  for (const p of plan.parts) {
    assert.ok(plan.shopping.includes(p.group + '\n- ' + p.quantity + ' × ' + p.label));
    assert.ok(plan.bom.includes('"' + p.category + '"'));
  }
  assert.doesNotMatch(plan.shopping, /price|cost|\$/i);
  assert.match(plan.bom, /"Mill"/);
  assert.throws(() => compileGuide(parts, {...guide(), parts: [{id:'pin', category:'typo'}]}), /parts\[0\]\.category/);
  assert.throws(() => compileGuide(parts, {...guide({actions:[{type:'print', part:'pin'}]}),
    parts: [{id:'pin', category:'hardware'}]}), /printable category/);
});

test('legacy and generated guides distinguish purchases without assuming unknowns are bought', () => {
  const model = ['flight_controller','camera_mount','M3_screw','camera','panel','kit'].map(id => ({...parts[0], id}));
  const categories = plan => Object.fromEntries(plan.parts.map(p => [p.id,p.category]));
  assert.deepEqual(categories(compileGuide(model)), {flight_controller:'electronics',camera_mount:'unclassified',
    M3_screw:'hardware',camera:'electronics',panel:'unclassified',kit:'unclassified'});
  const plan = compileGuide(model, {...guide(), parts: [{id:'camera', process:'Buy'}, {id:'panel', process:'Laser cut'},
    {id:'kit', process:'Buy'}, {id:'M3_screw', category:'printable'}]});
  assert.deepEqual(categories(plan), {flight_controller:'electronics',camera_mount:'unclassified',
    M3_screw:'printable',camera:'electronics',panel:'fabricated',kit:'purchased'});
});

test('parallel cues stay independent of offsets and respect explicit timing', () => {
  const toolPath = [[0, 1, 0], [2, 1, 0]];
  const p = compileGuide(parts, guide({actions: [{...insert, type: 'fasten', from: [0, 5, 0], toolPath},
    {part: 'cap', type: 'glue', start: .1, end: .8}]}));
  const [a, b] = p.steps[0].tracks;
  assert.deepEqual(a.toolPath, toolPath);
  assert.deepEqual(a.offsets, [[0, 5, 0], [0, 0, 0]]);
  assert.deepEqual([a.start, a.end, b.start, b.end], [0, 1, .1, .8]);
  assert.deepEqual(p.tools, ['Driver', 'Glue applicator']);
  for (const [type, tool] of Object.entries({print: 'nozzle', cut: 'cutter', route: 'probe', inspect: 'probe', move: undefined})) {
    assert.equal(compileGuide(parts, guide({actions: [{...insert, type}]})).steps[0].tracks[0].tool, tool);
  }
});

test('malformed guides fail with context instead of generating a fallback', () => {
  for (const source of [null, {}, {version: 2}, {version: 1, steps: []}, guide({typo: true}),
    guide({duration: 0}), guide({focus: ['cap']}), guide({actions: [insert, insert]}),
    {...guide(), parts: [{id: 'cap', quantity: 1.2}]}, ...[{type: 'constructor'}, {part: 'missing'},
      {axis: [0, 0, 0]}, {from: [0, 1]}, {start: .7, end: .1}, {tool: 'hammer'}, {degrees: Infinity},
      {offsets: [[0, 0, 0], [0, 3, 0]]}].map(patch => guide({actions: [{...insert, ...patch}]}))]) {
    assert.throws(() => compileGuide(parts, source), /Build guide /);
  }
});

test('file loader distinguishes missing, valid and invalid sidecars', async t => {
  const {loadGuide} = await import('../../dist/build-it/load.js');
  const {mkdtemp, rm, writeFile} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const dir = await mkdtemp(tmpdir() + '/build-guide-');
  t.after(() => rm(dir, {recursive: true, force: true}));
  const model = dir + '/assembly.glb';
  assert.equal((await loadGuide(model, parts)).generated, true);
  await writeFile(model + '.build.json', JSON.stringify(guide({actions: [insert]})));
  assert.equal((await loadGuide(model, parts)).generated, false);
  await writeFile(model + '.build.json', '{');
  await assert.rejects(loadGuide(model, parts), SyntaxError);
});

test('PETG yields one isolated bed per part without changing other materials', () => {
  const model = parts.map(p => ({...p, material: p.id === 'cap' ? 'Polycarbonate' : 'PETG (Matte Charcoal)'}));
  const plan = compileGuide(model);
  const prints = plan.steps.filter(s => s.tracks[0]?.print);
  assert.deepEqual(prints.map(s => s.visible), [['base'], ['pin']]);
  assert.equal(plan.parts.find(p => p.id === 'cap').process, 'Needs review');
  assert.ok(!plan.bom.includes('Other parts'));
  const explicit = compileGuide(parts, guide({actions: [{type:'print', part:'base'}]}));
  assert.equal(explicit.parts.find(p => p.id === 'base').process, 'Filament print');
  assert.ok(!plan.shopping.includes('Unspecified'));
  assert.equal(plan.steps.at(-1).visible.length, 3);
  const authored = compileGuide(model, {...guide({actions: [{type:'print', part:'base'}]}), initial:['cap']});
  assert.deepEqual(authored.steps[0].visible, ['base']);
});

test('batched placement seats the lid after inserts and seal, before any lid screw', () => {
  const part = (id, y, height) => ({id, center:[0,y,0], size:[1,height,1]});
  const model = [...Array.from({length:37}, (_,i) => part('body_'+i, 1, 2)),
    part('M3_lid_-9_74',24.5,9), part('radome_lid',26,4), part('insert_lid_-9_74',21,6),
    part('compressed_perimeter_seal',23.25,1.5), part('lid screw',24.5,9)];
  const steps = compileGuide(model).steps.filter(s => s.section === 'Illustrative placement');
  const at = id => steps.findIndex(s => s.visible.includes(id));
  const lid = at('radome_lid');
  assert.ok(at('insert_lid_-9_74') >= 0 && at('insert_lid_-9_74') < lid);
  assert.ok(at('compressed_perimeter_seal') < lid);
  assert.ok(at('M3_lid_-9_74') > lid && at('lid screw') > lid);
  assert.equal(steps.at(-1).visible.length, model.length);
});

test('printer checks use export units, plate spacing, Z height and corner exclusions', async () => {
  const {printers, dimensions, plateSize, fit} = await import('../../dist/ui/build-printers.js');
  const profile = name => printers.find(p => p.name.endsWith(name));
  const shell = {size:[.242435,.024,.093],quantity:2};
  const size = dimensions(shell, 1000);
  assert.equal(fit(size, profile('P2S')), 'fits');
  assert.equal(fit(size, profile('A1 mini')), 'oversize');
  assert.equal(fit(plateSize([shell], 1000), profile('P2S')), 'oversize');
  assert.equal(fit([200,240,150], profile('MK4')), 'rotate');
  assert.equal(fit([256,256,256], profile('P2S')), 'fits');
  assert.equal(fit([250,250,100], profile('P1')), 'oversize');
  assert.equal(fit([100,100,257], profile('P2S')), 'height');
  assert.equal(fit(size, profile('Other')), 'unknown');
});

test('packing shares plates, splits excess copies and respects materials, rotations and cutter zones', async () => {
  const {pack} = await import('../../dist/ui/build-packing.js');
  const {printers} = await import('../../dist/ui/build-printers.js');
  const run = (parts, name='P2S', colors=false) => pack(parts,1,printers.find(p=>p.name.endsWith(name)),colors);
  const a = {id:'a',quantity:1,size:[242.435,24,93],material:'PETG'};
  const b = {...a,id:'b',size:[93,24,242.435]};
  const pair = run([a,b]);
  assert.equal(pair.plates.length,1);
  assert.equal(pair.plates[0].pieces[1].rotated,true);
  assert.equal(run([{...a,quantity:3}]).plates.length,2);
  assert.equal(run([a,{...b,material:'PLA'}]).plates.length,2);
  assert.equal(run([a,b],'P2S',true).plates.length,2);
  assert.equal(run([a],'A1 mini').manual.length,1);
  assert.equal(run([{...a,quantity:501}]),null);
  const batch = run([{...a,size:[29,12,41],quantity:80}],'P1');
  assert.equal(batch.plates.flatMap(p=>p.pieces).length,80);
  for (const {pieces} of batch.plates) for (const [i,p] of pieces.entries()) {
    assert.ok(p.x>=23 || p.y>=33);
    assert.ok(p.x>=3 && p.y>=3 && p.x+p.w<=253 && p.y+p.h<=253);
    for (const q of pieces.slice(i+1)) assert.ok(p.x+p.w+5<=q.x || q.x+q.w+5<=p.x || p.y+p.h+5<=q.y || q.y+q.h+5<=p.y);
  }
});
