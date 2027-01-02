// Read only the explicitly selected examples. Never pass revisions, authors, or project paths into the capture.
import {registerViewerHost} from '../../dist/viewer-host.js';
import {loadSolverStudies} from '../../dist/solver-studies.js';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const here=fileURLToPath(new URL('.',import.meta.url));
const jobs={};
registerViewerHost({rpc:{handle:(name,h)=>jobs[name]=h},ui:{registerArtifact(){},registerCommand(){}},log:{info(){},warn(){}}});
async function store(name,data){
  const bytes=JSON.stringify(data,(key,v)=>typeof v==='string'?v.replace(/\/Users\/[^/\s]+\/[^"\n<>]*/g,'demo'):v);
  assert(!/\/Users\/|@[^ ]+\.(com|io)\b|swifty|\/private\/var\//i.test(bytes));
  await writeFile(resolve(here,name+'.json'),bytes);console.log(name,bytes.length);
}
const root=name=>resolve(here,'../../projects',name);
const kestrel=root('kestrel_vtol');
const studies=loadSolverStudies(resolve(kestrel,'artifacts/latest/kestrel_vtol.glb'),kestrel);
assert(studies.length===5 && studies.every(s=>!s.stale));
await store('wind',{studies});
const projectPath=root('power_rack');
const runs=await jobs['viewer.listSimulations']({projectPath});
const simulations=runs.simulations.map(({fieldPath,...r})=>r);
assert(simulations.length===3 && simulations.every(s=>!s.stale));
const fields={};
for(const {runId} of simulations)fields[runId]=await jobs['viewer.loadSimulationField']({projectPath,runId});
await store('loads',{simulations,fields});
const prep=await jobs['solidcraft.prepare']({gltfPath:resolve(root('sat_rx_usbc'),'artifacts/latest/sat_rx_enclosure.glb')});
const {rf,farfield,circuit,pcb,wiring}=prep.electronics;
const em=prep.studies.filter(s=>['rf_network','electromagnetics'].includes(s.adapter));
assert(em.length===2 && em.every(s=>!s.stale));
assert.equal(farfield.run_id,em.find(s=>s.adapter==='electromagnetics').id);
console.log('RX',farfield.frequency_ghz,farfield.peak_gain_dbi,farfield.theta_deg.length,farfield.phi_deg.length,Object.keys(circuit));
await store('receiver',{studies:em,electronics:{rf,farfield,circuit:{pcbSvg:circuit.pcbSvg},pcb:pcb&&{outlineMm:pcb.outlineMm,copperLayers:pcb.copperLayers,nets:pcb.nets,footprints:pcb.footprints},wiring:wiring&&{errors:wiring.errors}}});
