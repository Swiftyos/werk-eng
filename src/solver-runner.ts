import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {loadSolverStudies} from './solver-studies.ts';

// Explicit, local installation opt-in. No executable, path or command comes from the UI.
const registration = new URL('../kestrel.local.json',import.meta.url);
type Job = {id:string; token:string; pending:boolean; error?:string; studies?:ReturnType<typeof loadSolverStudies>};
let job:Job|undefined;
export function solverRequest(payload:unknown, lookup:(token:string)=>string|undefined) {
  const {token,id,date,values,poll} = payload as {token:string;id:string;date:string;values:number[];poll?:string};
  if (poll) {
    if (!job || job.id!==poll || job.token!==token) throw Error('Run expired. Reload the model.');
    return job;
  }
  if (job?.pending) throw Error('Another solver run is in progress.');
  if (!fs.existsSync(registration)) throw Error('Enable this checkout with studies/enable_viewer.py first.');
  const config = JSON.parse(fs.readFileSync(registration,'utf8')) as {root:string;paths:string[];hashes:Record<string,string>};
  const project = path.join(config.root,'projects/kestrel_vtol');
  const model = path.join(project,'artifacts/latest/kestrel_vtol.glb');
  if (!token || lookup(token)!==model || fs.realpathSync(model)!==model) throw Error('Open the registered Kestrel model.');
  for (const [name,hash] of Object.entries(config.hashes)) {
    const file = path.join(config.root,name);
    if (fs.realpathSync(file)!==file || createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==hash)
      throw Error('Solver code changed. Review and re-enable the checkout.');
  }
  const current = loadSolverStudies(model,project);
  if (current.length!==5 || !current.some(s=>s.id===id) || current.some(s=>s.stale || s.createdAt!==date))
    throw Error('Results changed. Reload Kestrel before running.');
  const settings:Record<string,number[]> = {};
  for (const study of current) {
    const specs = study.metrics.result.parameters as {value:number;min:number;max:number}[];
    const args = study.id===id ? values : specs.map(p=>p.value);
    if (!Array.isArray(args) || args.length!==specs.length || !args.every((v,i)=>Number.isFinite(v) && v>=specs[i].min && v<=specs[i].max))
      throw Error('Check solver input ranges.');
    settings[study.id.slice(7)] = args;
  }
  const run:Job = {id:randomUUID(),token,pending:true};
  const env = {...process.env, PATH:[...config.paths,process.env.PATH].join(path.delimiter),PYTHONDONTWRITEBYTECODE:'1'};
  execFile(path.join(config.paths[0],'python3'),['projects/kestrel_vtol/studies/run.py',JSON.stringify(settings)],
    {cwd:config.root,env,timeout:210000},(err,stdout)=>{
      run.pending=false;
      if (err) {run.error='Solver failed. Previous results retained. Check studies/evidence logs.'; return;}
      const next = loadSolverStudies(model,project);
      if (next.length!==5 || next.some(s=>s.stale || s.createdAt===date) || !stdout.includes('Matched')) {
        run.error='Could not verify new results. Reload Kestrel.'; return;
      }
      run.studies=next;
    });
  job=run;
  return run;
}
