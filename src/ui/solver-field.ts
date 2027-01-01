import type {CadViewport} from '../../vendor/viewport/viewport.js';
import {fieldScene, ramps, type Field} from './solver-scene.ts';
import {valid, renderSolverStudy, bindSolverPlots} from './solver-plots.ts';

export function openField(host:HTMLElement, vp:CadViewport, data:unknown, date:string,
    esc:(s:unknown)=>string, exit:()=>void, rerun:(values:number[])=>Promise<void>) {
  if (!valid(data)) return;
  const specs = ('parameters' in data ? data.parameters : []) as {label:string;min:number;max:number;step:number;value:number}[];
  if (!Array.isArray(specs) || !specs.every(p=>p && typeof p.label==='string' && [p.value,p.min,p.max,p.step].every(Number.isFinite))) return;
  const controls = `<form class="field-inputs">
      ${specs.map(p=>p.label==='Adaptive mesh' ? (p.max===1 ? `<label>Adaptive mesh<input type="checkbox" ${p.value?'checked':''}></label>` : `<input type="hidden" value="0">`) : `<label>${esc(p.label)}<input type="number" required min="${p.min}" max="${p.max}" step="${p.step}" value="${p.value}"></label>`).join('')}
      <button type="submit">Run simulation</button><small role="status">Solved ${esc(new Date(date).toLocaleTimeString())}</small>
    </form>`;
  function bindInputs(card:HTMLElement) {
    const form = card.querySelector('form')!;
    const inputs = Array.from(form.querySelectorAll('input'));
    const submit = form.querySelector('button')!;
    const status = form.querySelector<HTMLElement>('[role=status]')!;
    form.hidden = !inputs.length;
    form.oninput = ()=>{status.textContent='Not run · showing previous results';};
    form.onsubmit = async event=>{
      event.preventDefault();
      if (submit.disabled || !form.reportValidity()) return;
      submit.disabled=true;
      inputs.forEach(input=>input.disabled=true);
      submit.textContent='Running…';
      status.textContent='Solving all studies · showing previous results';
      try {
        await rerun(inputs.map(input=>input.type==='checkbox'?Number(input.checked):Number(input.value)));
      } catch (error) {
        status.textContent=error instanceof Error ? error.message : String(error);
      } finally {
        inputs.forEach(input=>input.disabled=false);
        submit.disabled=false;
        submit.textContent='Run simulation';
      }
    };
  }
  if (!('field' in data) || !data.field) {
    if (!specs.length) return;
    host.classList.add('field-mode');
    host.innerHTML = `<section class="field-card">
      <header><button class="field-fold" type="button">${esc(data.title)}</button><button class="field-exit" aria-label="Close study">×</button></header>
      <div class="field-body"><small>Simulation only · ${esc(data.solver)}</small>${controls}
      ${renderSolverStudy(data,date,false,esc,true)}</div></section>`;
    const card = host.querySelector<HTMLElement>('.field-card')!;
    const body = card.querySelector<HTMLElement>('.field-body')!;
    card.querySelector<HTMLButtonElement>('.field-fold')!.onclick=()=>{body.hidden=!body.hidden;};
    card.querySelector<HTMLButtonElement>('.field-exit')!.onclick=exit;
    card.querySelectorAll('figure label').forEach(label=>label.removeAttribute('hidden'));
    bindInputs(card);
    bindSolverPlots(card,data);
    return ()=>{host.classList.remove('field-mode');host.replaceChildren();};
  }
  const field = data.field as Field;
  const points = data.plots[0].points, second = data.plots[1]?.points;
  const air = field.kind === 'aircraft', heat = field.kind === 'drive', roll = field.kind === 'roll';
  if (!(air || heat || roll) || !vp.parts.has('starboard_front_bell') || !vp.parts.has('port_wing_0')) return;
  const finite = (a:number[],n:number)=>Array.isArray(a) && a.length===n && a.every(Number.isFinite);
  if (air && (!Number.isFinite(field.speed) || !Number.isFinite(field.angle) || !(field.dx>0) ||
      !finite(field.mean,3) || !finite(field.origin,3) || !finite(field.rotation,9) || !finite(field.shape,3) ||
      ![16,20,24,28,32].includes(field.dx*1000) || field.shape.some((n,i)=>!Number.isInteger(n)||n<=0||n>4*Math.ceil([3.6,4.2,1.92][i]/field.dx/4)+4) || !Array.isArray(field.lines) || !field.lines.every(l=>Array.isArray(l) && l.length%3===0 && l.every(Number.isFinite)) ||
      !Array.isArray(field.pressure) || !field.pressure.length || !field.pressure.every(p=>finite(p,4) && p.slice(0,3).every((v,i)=>Number.isInteger(v)&&v>=0&&v<field.shape[i])))) return;
  if (roll && (!Number.isFinite(field.arm) || !finite(field.port,points.length))) return;
  if (!heat && (!second || second.length !== points.length || !points.every(([x],i)=>x===second[i][0]))) return;
  if (heat && (!Array.isArray(field.cases) || field.cases.length!==points.length ||
      !(['bell','pod','boom'] as const).every(k=>finite(field.axes?.[k],2) && field.axes[k][0]!==field.axes[k][1] &&
        field.cases.every(c=>finite(c?.[k],k==='boom'?97:7))))) return;
  const max = (pts:[number,number][])=>Math.max(...pts.map(p=>Math.abs(p[1]))) || 1;
  const primaryMax = max(points);
  const scene = fieldScene(vp,field);
  const title = air ? 'Aircraft wind tunnel' : heat ? 'Heat transfer' : 'Roll recovery';
  const desc = air ? `${field.backend==='Metal GPU'?'Metal GPU':'CPU'} · ${field.speed} m/s · ${field.angle}°` : heat ? 'Lift drive · steady state' : 'Hover · single-axis response';
  const note = air ? `${field.outerShape ? `Adaptive · ${field.dx*2000} → ${field.dx*1000} mm` : `${field.dx*1000} mm grid`} · ${field.shape.join(' × ')}. Fixed propellers, no propwash. Forces not converged. Colours show final-quarter mean pressure; lines show final flow.` : heat ? 'One equivalent 1D thermal path repeated at four drives. Grey parts have no temperature data.' : 'Arrows show changes from hover thrust, not total thrust. Pivot position is illustrative.';
  const units = air ? 'Pa' : heat ? '°C' : 'N';
  const scale = air ? 'Mean gauge pressure' : heat ? 'Drive temperature' : 'Thrust change per rotor';
  const legend = [scene.low,(scene.low+scene.limit)/2,scene.limit];
  let index = air ? points.length-1 : Math.max(0,points.findIndex(p=>p[0]===(air?4:heat?10:0)));
  let running = false;
  let expanded = vp.container.clientWidth>=700;
  host.classList.add('field-mode');
  host.innerHTML = `<section class="field-card">
    <header><button class="field-fold" type="button">${title} <span></span></button><button class="field-exit" aria-label="Close study">×</button></header>
    <div class="field-body"><small>Simulation only · ${desc}</small>${controls}<div class="field-values"></div>
    <p>${note}</p>${renderSolverStudy(data,date,false,esc,true)}</div></section>
    <div class="field-dock"><div class="field-legend">${scale} · ${units}<div style="background:linear-gradient(90deg,${ramps[field.kind].join(',')})"></div>
    <div>${legend.map(n=>`<span>${n}</span>`).join('')}</div></div>
    <div class="field-controls"><button class="field-action" type="button"></button>
    <label>${air?'History':heat?'Loss':'Time'} <input type="range" min="0" max="${points.length-1}" value="${index}"><output></output></label></div></div>`;
  const card = host.querySelector<HTMLElement>('.field-card')!;
  const body = host.querySelector<HTMLElement>('.field-body')!;
  const dock = host.querySelector<HTMLElement>('.field-dock')!;
  const fold = host.querySelector<HTMLButtonElement>('.field-fold')!;
  const action = host.querySelector<HTMLButtonElement>('.field-action')!;
  const slider = dock.querySelector('input')!;
  const output = dock.querySelector('output')!;
  const values = host.querySelector<HTMLElement>('.field-values')!;
  let isolated = false, start = 0, raf = 0;
  function layout() {
    const w = host.clientWidth;
    const right = expanded && w>=700 ? card.offsetWidth+18 : 0;
    dock.style.maxWidth = `${w-right-24}px`;
    dock.style.left = `${(w-right)/2}px`;
    scene.fit(right,dock.offsetHeight+24);
  }
  function toggle() {
    body.hidden = !expanded;
    fold.querySelector('span')!.textContent = expanded ? '−' : '+';
    fold.setAttribute('aria-expanded',String(expanded));
    layout();
  }
  function update() {
    const [x,y] = points[index];
    const delta = heat ? NaN : second![index][1];
    scene.update(index,y,delta);
    output.textContent = air ? `${(x*1000).toFixed(1)} ms` : heat ? `${x} W` : `${x.toFixed(3)} s`;
    slider.value = String(index);
    slider.dispatchEvent(new Event('sample'));
    slider.setAttribute('aria-valuetext',output.textContent);
    const rows:[string,string,number][] = [];
    if (field.kind === 'aircraft') {
      const scale = Math.max(...field.mean.map(Math.abs));
      for (const [label,k] of [['Mean drag',0],['Mean lift',2],['Mean lateral',1]] as const) {
        rows.push([label,field.mean[k].toFixed(2)+' N',Math.abs(field.mean[k])/scale]);
      }
    } else if (field.kind==='drive') {
      const c = field.cases[index];
      for (const [label,temp] of [['Bell top',c.bell[0]],['Pod top',c.pod[0]],['Boom at drive',c.boom[0]],['Wing sink',c.boom[c.boom.length-1]]] as const) {
        rows.push([label,temp.toFixed(2)+' °C',(temp-scene.low)/(scene.limit-scene.low)]);
      }
    } else {
      const left = field.port[index];
      rows.push(['Roll',y.toFixed(2)+'°',Math.abs(y)/primaryMax],['Port · each',left.toFixed(3)+' N',Math.abs(left)/scene.limit],['Starboard · each',delta.toFixed(3)+' N',Math.abs(delta)/scene.limit]);
    }
    values.innerHTML = rows.map(([k,v,t])=>`<div>${k}<b>${v}</b><i style="width:${100*Math.min(1,t)}%;background:${ramps[field.kind][heat?3:1]}"></i></div>`).join('');
    vp.dirty = true;
  }
  function sync() {
    action.textContent = air ? (scene.streamlines.visible?'Hide flow':'Show flow') : heat ? (isolated?'Aircraft':'Zoom drive') : running?'Pause':'Play';
    vp.dirty = true;
  }
  function tick(time:number) {
    if (!running) return;
    if (roll) {
      const elapsed = (time-start)/1000;
      while (index+1<points.length && points[index+1][0]<=elapsed) index++;
      update();
      if (index===points.length-1) {running=false;sync();return;}
    }
    raf = requestAnimationFrame(tick);
  }
  slider.oninput = ()=>{
    if (roll) {running=false;cancelAnimationFrame(raf);sync();}
    index=slider.valueAsNumber;update();
  };
  action.onclick = ()=>{
    if (air) scene.streamlines.visible = !scene.streamlines.visible;
    else if (heat) {isolated=!isolated;scene.isolate(isolated);layout();}
    else {
      running=!running;
      cancelAnimationFrame(raf);
      if (running) {
        if (index===points.length-1 && roll) index=0;
        start=performance.now()-1000*points[index][0];
        raf=requestAnimationFrame(tick);
      }
    }
    sync();
  };
  host.querySelector<HTMLButtonElement>('.field-exit')!.onclick=exit;
  fold.onclick=()=>{expanded=!expanded;toggle();};
  bindInputs(card);
  bindSolverPlots(card,data,slider);
  const observer = new ResizeObserver(layout);
  observer.observe(host);
  toggle();update();sync();
  if (running) raf=requestAnimationFrame(tick);
  return ()=>{
    observer.disconnect();cancelAnimationFrame(raf);scene.close();
    host.classList.remove('field-mode');host.replaceChildren();
  };
}
