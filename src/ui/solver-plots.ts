type Plot = {title: string; x: string; y: string; points: [number, number][]};
type Result = {title: string; solver: string; summary: string; limitations: string;
  metrics: {label: string; value: number; unit: string}[]; plots: Plot[]};

export function valid(value: unknown): value is Result {
  const r = value as Result;
  const text = (s: unknown) => typeof s === 'string';
  return !!r && [r.title, r.solver, r.summary, r.limitations].every(text) &&
    Array.isArray(r.metrics) && r.metrics.length > 0 && r.metrics.every(m => m && text(m.label) && text(m.unit) && Number.isFinite(m.value)) &&
    Array.isArray(r.plots) && r.plots.length > 0 && r.plots.every(p => p && [p.title,p.x,p.y].every(text) &&
      Array.isArray(p.points) && p.points.length >= 2 && p.points.length <= 10000 &&
      p.points.every((pt,i) => Array.isArray(pt) && pt.length === 2 && pt.every(Number.isFinite) && (!i || pt[0] > p.points[i-1][0])));
}

const fmt = (n: number) => Number(n.toPrecision(4)).toString();
function axes({points}: Plot) {
  const values = points.map(p => p[1]);
  const min = Math.min(...values), max = Math.max(...values);
  const left = points[0][0], right = points[points.length-1][0];
  const x = (v: number) => 59+325*(v-left)/(right-left);
  const y = (v: number) => max === min ? 76 : 134-116*(v-min)/(max-min);
  return {x,y,left,right,min,max};
}

export function renderSolverStudy(value: unknown, date: string, stale: boolean, esc: (s: unknown) => string, inline = false): string {
  if (stale || !valid(value)) return `<section class="solver-report">${stale ? 'Inputs changed or missing, or solver evidence does not match' : 'Incomplete study data'}. Rerun the studies and reopen this model.</section>`;
  const charts = value.plots.map(p => {
    const {x,y,left,right,min,max} = axes(p);
    const ticks = [...new Set([min,(min+max)/2,max])];
    const line = p.points.map(([a,b]) => `${x(a).toFixed(2)},${y(b).toFixed(2)}`).join(' ');
    return `<figure><strong>${esc(p.title)}</strong><div>${esc(p.y)}</div>
      <svg viewBox="-24 0 432 164" role="img" aria-label="${esc(p.y)} vs ${esc(p.x)}">
      ${ticks.map(v => `<path d="M59 ${y(v)}h325" stroke="var(--sc-border-strong)"/><text x="52" y="${y(v)+4}" text-anchor="end">${fmt(v)}</text>`).join('')}
      ${[left,(left+right)/2,right].map(v => `<text x="${x(v)}" y="155" text-anchor="middle">${fmt(v)}</text>`).join('')}
      <polyline points="${line}" fill="none" stroke="var(--sc-blue-text)" stroke-width="2.4"/>
      <circle r="4" fill="var(--sc-blue-text)"/></svg>
      <label${inline ? ' hidden' : ''}>${esc(p.x)}<input type="range" min="0" max="${p.points.length-1}" value="${Math.floor(p.points.length/2)}"></label>
      <output></output></figure>`;
  });
  const checks = value.metrics.map(m => `<div><dt>${esc(m.label)}</dt><dd>${fmt(m.value)} ${m.unit === '1' ? '' : esc(m.unit)}</dd></div>`).join('');
  if (inline) return `<section class="solver-report"><div class="solver-charts">${charts.join('')}</div>
    <details><summary>Method and checks</summary><p>${esc(value.solver)} · ${esc(new Date(date).toLocaleString())}</p>
    <p>${esc(value.summary)}</p><p>${esc(value.limitations)}</p><dl>${checks}</dl></details></section>`;
  return `<section class="solver-report"><strong>${esc(value.title)}</strong>
    <div class="solver-meta">${esc(value.solver)} · ${esc(new Date(date).toLocaleString())}</div>
    <p>${esc(value.summary)}</p><aside><b>Model limits</b> · ${esc(value.limitations)}</aside>
    <div class="solver-charts">${charts.join('')}</div>
    <dl>${checks}</dl></section>`;
}

export function bindSolverPlots(root: HTMLElement, value: unknown, shared?: HTMLInputElement) {
  if (!valid(value)) return;
  root.querySelectorAll('.solver-report figure').forEach((fig,i) => {
    const slider = shared ?? fig.querySelector('input')!;
    const marker = fig.querySelector('circle')!;
    const p = value.plots[i];
    const {x,y} = axes(p);
    const update = () => {
      const [a,b] = p.points[slider.valueAsNumber];
      marker.setAttribute('cx',String(x(a)));
      marker.setAttribute('cy',String(y(b)));
      const text = `${p.x}: ${fmt(a)} · ${p.y}: ${fmt(b)}`;
      fig.querySelector('output')!.textContent = text;
      if (!shared) slider.setAttribute('aria-valuetext',text);
    };
    slider.addEventListener(shared ? 'sample' : 'input', update);
    update();
  });
}
