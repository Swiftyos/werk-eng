import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {loadSolverStudies} from '../../dist/solver-studies.js';
import {renderSolverStudy} from '../../dist/ui/solver-plots.js';

test('saved studies require matching geometry and solver inputs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-test-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const project = path.join(fs.realpathSync(root),'projects/test');
  fs.mkdirSync(project, {recursive:true});
  const inputs = {};
  for (const name of ['model.glb','spine.yaml','case.py']) {
    fs.writeFileSync(path.join(project,name),name);
    inputs['projects/test/'+name] = createHash('sha256').update(name).digest('hex');
  }
  const read = () => loadSolverStudies(path.join(project,'model.glb'),project);
  assert.deepEqual(read(), []);
  const result = {inputs:['projects/test/case.py'], title:'Sweep', solver:'Test', summary:'Example', limitations:'Test only',
    metrics:[{label:'Peak',value:2,unit:'K'}], plots:[{title:'Curve',x:'s',y:'K',points:[[0,2],[1,2]]}]};
  const runId = '20270101T180425426996Z';
  const archive = path.join(project,'studies/evidence',runId);
  fs.mkdirSync(archive,{recursive:true});
  const published = path.join(project,'model.studies.json');
  const bytes = JSON.stringify({version:2,runId,createdAt:new Date().toISOString(),inputs,studies:{heat:result}});
  fs.writeFileSync(published,bytes);
  assert.deepEqual(read()[0].metrics, {});
  fs.writeFileSync(path.join(archive,'inputs.json'),JSON.stringify(inputs));
  fs.writeFileSync(path.join(archive,'results.json'),bytes);
  fs.writeFileSync(published,bytes.replace('Peak','Altered'));
  assert.equal(read()[0].stale,true);
  fs.writeFileSync(published,bytes);
  const [study] = read();
  assert.equal(study.stale,false);
  const render = s => renderSolverStudy(s.metrics.result,s.createdAt,s.stale,String);
  assert.match(render(study), /polyline/);
  assert.doesNotMatch(render(study), /NaN/);
  study.metrics.result.plots[0].points[1][1] = Infinity;
  assert.match(render(study), /Incomplete/);
  fs.writeFileSync(path.join(project,'case.py'),'changed');
  assert.match(render(read()[0]), /Inputs changed/);
  assert.deepEqual(read()[0].metrics, {});
  fs.unlinkSync(path.join(project,'case.py'));
  assert.equal(read()[0].stale,true);
});


test('Kestrel panel reads only checked whole-aircraft and coupled display samples', () => {
  const project = fs.realpathSync('projects/kestrel_vtol');
  const model = path.join(project,'artifacts/latest/kestrel_vtol.glb');
  const studies = loadSolverStudies(model,project);
  assert.equal(studies.length,5);
  for (const study of studies) {
    assert.equal(study.stale,false);
    const result = study.metrics.result;
    assert.ok(result.parameters.every(p=>p.min<=p.value && p.value<=p.max));
    assert.match(renderSolverStudy(result,study.createdAt,false,String,true), /Method and checks/);
    const field = result.field;
    if (study.id==='solver:aero') {
      assert.equal(field.kind,'aircraft');
      assert.equal(field.speed,result.parameters[0].value);
      assert.equal(field.dx*1000,result.parameters[3].value);
      if (result.parameters[4].value) {
        assert.equal(field.backend,'Metal GPU');
        assert.ok(field.outerShape.every((n,i)=>field.offset[i]>=2 && field.shape[i]/2+field.offset[i]<=n-2));
      } else assert.deepEqual(field.shape,[3.6,4.2,1.92].map(v=>4*Math.ceil(v/field.dx/4)));
      assert.ok(['Metal GPU','CPU'].includes(field.backend));
      assert.equal(result.metrics[0].value,115);
      assert.ok(field.lines.length && field.pressure.length);
      assert.ok(field.pressure.every(([x,y,z,p])=>Number.isFinite(p) && [x,y,z].every((v,i)=>v>=0 && v<field.shape[i])));
    } else if (study.id==='solver:heat') {
      assert.deepEqual(field.cases.map(c=>c.bell[0]),result.plots[0].points.map(p=>p[1]));
    } else if (study.id==='solver:electronics' || study.id==='solver:rf') {
      assert.match(result.solver,/ngspice|nec2c/i);
      assert.ok(result.metrics.length && result.plots.length>=2);
    } else {
      assert.equal(result.plots[0].points[0][1],result.parameters[0].value);
      assert.ok(field.port.every((v,i)=>v===-result.plots[1].points[i][1]));
    }
  }
});
