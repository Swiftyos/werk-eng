import {tryMenus} from './try-menu.ts';
import {profiles} from './try-motion.ts';
import {worlds} from './try-world.ts';
import {surfaces} from './try-sensors.ts';

const paths={
  reset:'M3 11a9 9 0 1 1 2 7M3 4v7h7',
  camera:'M4 7h3l2-3h6l2 3h3a2 2 0 0 1 2 2v9q0 2-2 2H4q-2 0-2-2V9q0-2 2-2zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  panel:'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2zM15 4v16',
  down:'M6 9l6 6 6-6', check:'M4 12l5 5L20 6', close:'M6 6l12 12M6 18L18 6',
  sensors:'M2 12h5l3-9 4 18 3-9h5',
  space:'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
  surface:'M2 8l10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5',
  move:'M3 12h18m-3-3 3 3-3 3M6 9l-3 3 3 3M12 3v18m-3-3 3 3 3-3M9 6l3-3 3 3',
  info:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9v.2',
};
function icon(name:keyof typeof paths) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
}
function heading(name:keyof typeof paths,title:string) {
  return `<summary>${icon(name)}${title}${icon('down')}</summary>`;
}
function options(values:Record<string,string>) {
  return Object.entries(values).map(([id,label])=>`<option value="${id}">${label}</option>`).join('');
}
function field(id:string,label:string,value:number,min:number,max:number,step=.1) {
  return `<label>${label}<input id="try-${id}" type="number" value="${value}" min="${min}" max="${max}" step="${step}"></label>`;
}
export function panel(host:HTMLElement) {
  host.innerHTML = `<section class="try-stage">
    <div class="try-look">
      <button class="sc-sim-results-toggle" id="try-toggle" aria-controls="try-settings" aria-expanded="false">${icon('panel')} Simulation</button>
    </div>
    <div class="bp-controls try-controls">
      <div class="bp-transport try-dock" role="group" aria-label="Playback and view">
      <button class="bp-button" id="try-run" title="Pause">Pause</button>
      <button class="bp-button" id="try-reset" aria-label="Reset" title="Reset">${icon('reset')}</button>
      <div class="try-hud"><b id="try-status"></b><span id="try-pos"></span></div>
      <select id="try-view" aria-label="Camera"><option>Orbit</option><option>Onboard</option><option>Overview</option></select>
      <button class="bp-button" id="try-keys" title="Drive controls" aria-label="Drive controls" aria-pressed="false">${icon('move')}</button></div>
    </div>
    <div class="try-pad">${Object.entries({q:'Left',w:'Forward',e:'Right',r:'Up',a:'Turn L',s:'Back',d:'Turn R',f:'Down'}).map(([key,label])=>`<button data-drive="${key}"><kbd>${key.toUpperCase()}</kbd><span>${label}</span></button>`).join('')}</div>
  </section><aside class="try-tools sc-sim-card" id="try-settings" aria-label="Try it settings">
    <header class="sc-sim-card-head"><div class="sc-sim-sf-col"><strong class="sc-sim-sf-title">Simulation</strong><span class="sc-sim-sf-sub">Interactive estimates</span></div>
      <button id="try-close" aria-label="Hide settings" title="Hide settings">${icon('close')}</button>
    </header>
    <div class="try-scroll sc-sim-card-body">
    <div class="sc-sim-actions"><button class="sc-sim-action-btn" id="try-home">Reset view</button><button class="sc-sim-action-btn" id="try-orbit" aria-pressed="false">Rotate</button></div>
    <div>
    <label>Environment<select id="try-world">${options(worlds)}</select></label>
    <label>Motion<select id="try-profile">${options(profiles)}</select></label>
    <button class="sc-sim-action-btn" id="try-auto" type="button">Use suggested setup</button>
    <div id="try-help"></div><div id="try-fit"></div></div>
    <details id="try-survey" open>${heading('sensors','Survey progress')}
      <p id="try-score"></p>
      <canvas id="try-map" width="384" height="416" aria-label="Top-down survey and vehicle heading"></canvas>
      <p id="try-legend"></p>
    </details>
    <details id="try-crane">${heading('move','East quay crane')}
      <label>Trolley reach<input type="range" id="try-travel" min="0" max="100" value="60"></label>
      <label>Lower spreader<input type="range" id="try-drop" min="0" max="100" value="80"></label>
      <button class="sc-sim-action-btn" id="try-quay">View crane</button>
      <p>Powered travel and hoist. No load attachment or cable sway.</p>
    </details>
    <details id="try-physics">${heading('move','Forces & mass')}
      <p id="try-assumptions"></p>
      ${field('mass','Total mass · kg',5,.01,100000,.01)}${field('payload','Added load · kg',0,0,100000,.01)}
      ${field('friction','Ground friction μ',.6,0,2,.01)}${field('drive','Drive force · N',30,0,100000,.1)}
      <div id="try-air">
        ${field('thrust','Max thrust · N',90,0,1000000)}${field('area','Reference area · m²',.8,.001,5000,.001)}
        ${field('span','Wing span · m',3,.01,200,.001)}${field('drag','Drag coefficient',.08,0,3,.001)}
        ${field('density','Air density · kg/m³',1.225,.01,3,.001)}${field('lag','Motor lag · ms',45,0,5000,1)}
      </div>
      <p id="try-forces"></p>
    </details>
    <details id="try-cargo">${heading('space','Move objects')}
      <label>Control<select id="try-object"><option value="-1">CAD model</option></select></label>
      ${field('cargoMass','Object mass · kg',5,.01,10000,.01)}${field('push','Applied force · N',80,0,100000)}
      <button class="sc-sim-action-btn" id="try-add">Add test cube</button>
      <p id="try-cargoRead"></p>
      <p>Select an object, then use W/S and Q/E to push, R/F to lift or press and A/D to twist. Reset restores the scene.</p>
    </details>
    <details>${heading('sensors','Live sensors')}<div id="try-data"></div>
      ${field('angle','Beam elevation °',-8,-90,90,1)}
    </details>
    <details>${heading('space','Space & conditions')}
      ${field('width','Width · m',7,.5,2000)}${field('depth','Length · m',10,.5,5000)}${field('height','Height · m',3.4,.5,500)}
      ${field('scale','Model scale ×',1,.001,1000,.001)}${field('heading','CAD heading · °',180,-180,180,1)}${field('wind','Wind +X · m/s',0,-25,25)}
      <div id="try-water">${field('current','Current +X · m/s',0,-5,5)}${field('draft','Draft · % height',40,1,100,1)}</div>
      ${field('ambient','Ambient · °C',20,0,30)}${field('lux','Incident · lx',400,0,120000,10)}${field('visibility','Visibility · m',100,.1,10000)}
      ${field('mhz','Beacon · MHz',2400,100,6000,1)}
    </details>
    <details>${heading('surface','Surface properties')}
      <label>Edit preset<select id="try-surface">${options(Object.fromEntries(Object.keys(surfaces).map(k=>[k,k])))}</select></label>
      ${field('temperature','Surface · °C',22,-60,500)}${field('emissivity','IR emissivity',1,0,1,.01)}${field('reflectance','Diffuse reflectance',1,0,1,.01)}${field('absorption','Sound absorption',1,0,1,.01)}${field('impedance','Acoustic Z · MRayl',1,.0001,100,.001)}${field('rfLoss','RF loss · dB/object',1,0,200)}
      <button id="try-restore">Restore preset</button>
      <p>Session only. Applies to sensor targets of this class, not the CAD finish or camera colours.</p>
    </details>
    <details id="try-joint">${heading('move','Move a part')}<label>Part<select id="try-part"></select></label>
      <label>Drive<select id="try-jointMode"><option value="manual">Manual</option><option value="servo">Servo</option></select></label>
      <label>Local axis<select id="try-axis"><option>X</option><option>Y</option><option>Z</option></select></label>
      <label>Pivot · % of diagonal<input id="try-pivot" type="range" min="0" max="100" value="50"></label>
      <label>Rotation · °<input id="try-rotate" type="range" min="-180" max="180" value="0"></label>
      <div id="try-servo">
      ${field('partMass','Part mass · kg',1,.001,10000,.001)}${field('torque','Motor limit · N·m',2,0,100000,.01)}
      ${field('strength','Rated limit · N·m',0,0,1000000,.01)}${field('jointLoad','Applied load · N·m',0,-100000,100000,.01)}
      ${field('jointMin','Minimum · °',-180,-180,180,1)}${field('jointMax','Maximum · °',180,-180,180,1)}
      <p>Uniform box inertia. Zero rating means unknown. Overload is a warning, not a fracture prediction. Part mass is included in total mass, not added again.</p>
      </div>
      <p id="try-jointRead"></p>
    </details>
    <details>${heading('info','Model limits')}<p>Assisted flight estimates, not measured performance. Box contacts, no joint chains or self-collision. Fit mode is kinematic. Static fixtures and decorative detail cannot be driven. Fit uses a rotated box envelope, not exact contact. Dimensions stretch scenery. Verify CAD units and draft.</p>
    <p>One centre ray against simplified solids, not decorative trim. Ideal IMU and range. Greybody IR, diffuse light, single echo relative to a perfect reflector at 1 m. No noise, multipath or detection threshold.</p>
    <p>0 dBm beacon at spawn. Free-space loss plus per-object estimates near 2.4 GHz and bulk water loss. Flat water, no waves or hull solver. Not calibrated for hardware decisions.</p></details>
    </div>
  </aside>`;
  const get = (id:string)=>host.querySelector<HTMLInputElement>('#try-'+id)!;
  const num = (id:string)=>{
    const input = get(id);
    return Math.min(+input.max, Math.max(+input.min, Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : +input.defaultValue));
  };
  const set = (id:string,n:number)=>{get(id).value=String(n);};
  const props = structuredClone(surfaces);
  const temps:Record<string,number> = {};
  const surface = ()=>get('surface').value;
  function refresh() {
    set('temperature',temps[surface()] ?? 22);
    for (const [key,value] of Object.entries(props[surface()])) set(key,value);
  }
  get('surface').onchange = refresh;
  get('restore').onclick = ()=>{
    props[surface()] = {...surfaces[surface()]}; delete temps[surface()]; refresh();
  };
  get('temperature').oninput = ()=>{temps[surface()] = num('temperature');};
  for (const key of Object.keys(props.wood) as (keyof typeof props.wood)[]) {
    get(key).oninput = ()=>{props[surface()][key]=num(key);};
  }
  refresh();
  const menus=tryMenus(host,icon('camera'),icon('down'),icon('check'));
  const toggle=get('toggle'), run=get('run'), status=get('status');
  function fold() {
    const hidden=host.classList.toggle('try-fold');
    toggle.setAttribute('aria-expanded',String(!hidden));
    if (hidden) toggle.focus({preventScroll:true});
  }
  toggle.onclick=get('close').onclick=fold;
  get('keys').onclick=()=>get('keys').setAttribute('aria-pressed',String(host.classList.toggle('try-driving')));
  host.classList.add('try-fold'); toggle.setAttribute('aria-expanded','false');
  function sync() {
    menus.sync();
    if (run.title!==run.textContent) run.title=run.textContent || '';
    if (status.dataset.state!==status.textContent) status.dataset.state=status.textContent || '';
  }
  return {get,num,set,props,temps,stage:host.querySelector<HTMLElement>('.try-stage')!,sync,dispose:menus.dispose};
}
