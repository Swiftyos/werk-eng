import {handTools,type HandTool} from './build-hand-tools.ts';
import {download} from './build-export.ts';
import {createTransport} from './build-transport.ts';
import {buildActions, type SendChange, type StageRequest} from './build-actions.ts';
import type { BuildPlan, BuildStep } from './build-plan.js';

type Scene = {
  mmPerUnit: number;
  small: boolean;
  bench(plan:BuildPlan, drawer:number, picked:number[], page:number, open:(index:number)=>void, inspect:(id:string)=>void,take:(name:HandTool)=>void): void;
  chooseTool(name:HandTool|undefined,report:(text:string)=>void,pause:()=>void):void;
  frame(step: BuildStep, t: number): void;
  trays(plan: BuildPlan, selectedId?: string): void;
  reset(): void;
  stl(id: string): Blob;
  thumbnail?(id: string): HTMLCanvasElement;
};

const paths = {
  steps: 'M10 6h11M10 12h11M10 18h11M3 4l1.5-1v6M3 9h3M3 15a1.7 1.7 0 1 1 3 1l-3 4h3.5',
  cube: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
  checklist: 'm2 6 2 2 4-4m-6 9 2 2 4-4M11 6h10M11 13h10M3 20h18',
  auto: 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0M9 8l5 4-5 4zM16 8v8',
  warning: 'M10.3 4a2 2 0 0 1 3.4 0l8.1 14a2 2 0 0 1-1.7 3H3.9a2 2 0 0 1-1.7-3zM12 9v5m0 3v.1',
  reset: 'M3 10a9 9 0 1 1 2 8M3 4v6h6',
  copy: 'M9 9h12v12H9zM5 15H3V3h12v2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  prev: 'm15 5-7 7 7 7', next: 'm9 5 7 7-7 7',
  play: 'M6 4v16l13-8z', pause: 'M6 5h3v14H6zM15 5h3v14h-3z',
  replay: 'M4 12a8 8 0 1 0 8-8H8m4-3L8 4l4 4',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}

function icon(name: keyof typeof paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  if (name === 'play' || name === 'pause') path.setAttribute('fill', 'currentColor');
  svg.append(path);
  return svg;
}

function button(label: string, action: () => void, symbol?: keyof typeof paths, iconOnly = false) {
  const node = el('button', 'bp-button', iconOnly ? '' : label);
  node.type = 'button';
  if (symbol) node.prepend(icon(symbol));
  if (iconOnly) node.setAttribute('aria-label', node.title = label);
  node.onclick = action;
  return node;
}

function downloadBom(plan: BuildPlan) {
  const link = el('a');
  link.href = URL.createObjectURL(new Blob(['\uFEFF', plan.bom], { type: 'text/csv;charset=utf-8' }));
  link.download = 'bill-of-materials.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function caption(name: string, detail?: string) {
  const body = el('span', 'bp-body');
  body.append(el('strong', '', name));
  if (detail) body.append(el('span', 'bp-meta', detail));
  return body;
}

function disclosure(trigger: HTMLButtonElement, content: HTMLElement) {
  function expand(open: boolean) {
    trigger.setAttribute('aria-expanded', String(open));
    content.hidden = !open;
  }
  trigger.append(icon('next'));
  trigger.onclick = () => expand(!!content.hidden);
  expand(false);
  return expand;
}

function shopping(plan: BuildPlan, disposed: () => boolean, actions: ReturnType<typeof buildActions>, open: () => void) {
  const block = el('div', 'bp-shopping');
  const tile = el('span', 'bp-thumb');
  tile.append(icon('checklist'));
  const count = plan.shopping.split(/\r?\n/).filter(line => line.startsWith('- ')).length;
  const copy = button('Copy list', async () => {
    try {
      await navigator.clipboard.writeText(plan.shopping);
      if (disposed()) return;
      manual.hidden = true;
      status.textContent = 'Shopping list copied';
    } catch {
      if (disposed()) return;
      status.textContent = 'Copy the selected list manually:';
      manual.hidden = false;
      manual.select();
    }
  });
  const status = el('div', 'bp-status');
  status.setAttribute('role', 'status');
  const manual = el('textarea', 'bp-manual');
  manual.readOnly = manual.hidden = true;
  manual.value = plan.shopping;
  manual.setAttribute('aria-label', 'Shopping list');
  const summary = el('div','bp-buy-body');
  const head = button('', open);
  head.append(el('span','','Parts & supplies'),el('span','bp-total',count+' items'),icon('next'));
  const line = el('div','bp-actions');
  const options = el('div','bp-copy');
  const menu = el('div','bp-list-menu');
  menu.popover = 'auto';
  const more = el('button','bp-more');
  more.type = 'button';
  more.setAttribute('aria-label','Shopping list options');
  more.append(icon('next'));
  more.popoverTargetElement = menu;
  menu.append(button('Copy list', () => {
    menu.hidePopover();
    copy.click();
  }), button('Download list', () => {
    menu.hidePopover();
    download(new Blob([plan.shopping], {type:'text/plain;charset=utf-8'}), 'shopping-list.txt');
  }));
  options.append(copy,more,menu);
  line.append(options,actions.action('View categories',open,'bp-link'));
  summary.append(head,line);
  block.append(tile,summary,status,manual);
  return block;
}

export function mountBuildPlayer(host: HTMLElement, plan: BuildPlan, scene: Scene, send?: SendChange, stage?: StageRequest): () => void {
  const { steps, parts } = plan;
  const actions = buildActions(host, plan, scene.stl, scene.mmPerUnit, send, stage);
  let index = -1, progress = 0, disposed = false;
  let selected: string | undefined;
  const panel = el('aside', 'bp-panel');
  const header = el('div', 'bp-header');
  const tabs = el('div', 'bp-tabs');
  const stepsTab = button('Steps', () => showParts(false), 'steps');
  const partsTab = button('Parts', () => showParts(true), 'cube');
  tabs.append(stepsTab, partsTab);
  const reset = button('Reset view', () => scene.reset());
  header.append(reset, tabs);
  const instructions = el('div', 'bp-list');
  const inventory = el('div', 'bp-list');
  const workshop = el('div','bp-list bp-workshop');
  const benchTab = button(scene.small ? 'Bench' : 'Room', () => showBench());
  panel.append(instructions, inventory, workshop);
  const profile = plan.workshop;
  let drawer = 0, page = 0;
  const picked = new Map<string, number>();
  if (profile) tabs.prepend(benchTab);

  const controls=el('div','bp-hand-tools');
  const choices=el('div','bp-drawers');
  const hint=el('p');
  hint.setAttribute('role','status');
  const names=Object.keys(handTools) as HandTool[];
  let held:HandTool|undefined;
  function choose(name?:HandTool){
    held=name;
    if(name)transport.pause();
    Array.from(choices.children).forEach((node,i)=>node.setAttribute('aria-pressed',String(names[i]===name)));
    scene.chooseTool(name,text=>hint.textContent=text,transport.pause);
    hint.textContent=!name?'Select a tool to try on the assembly.':name==='measuring_tape_01'?'Drag between two points on the model to measure.':
      'Drag sideways on a part to '+(name==='pliers'?'squeeze the jaws.':'turn the driver.')+' Visual only. Select again to put away.';
  }
  for(const name of names)choices.append(button(handTools[name],()=>choose(held===name?undefined:name)));
  controls.append(choices,hint);
  if(profile && steps.length)instructions.append(controls);
  function take(name:HandTool){
    const i=steps.findIndex(s=>!s.tracks[0]?.print && s.visible.length>0);
    if(i<0)return;
    const target=index>=0&&!steps[index].tracks[0]?.print&&steps[index].visible.length?index:i;
    showParts(false,target,false);
    choose(name);
    instructions.scrollTop=0;
  }
  function showBench() {
    if (!profile) return;
    choose();
    transport.pause();
    reset.hidden = false;
    instructions.hidden = inventory.hidden = transport.element.hidden = true;
    workshop.hidden = false;
    for (const tab of [stepsTab,partsTab,benchTab]) tab.setAttribute('aria-pressed',String(tab===benchTab));
    const draws = el('div','bp-drawers');
    const contents = el('div','');
    const staged = el('div','');
    const heading = (s:string) => el('strong','bp-bench-heading',s);
    function inspect(id:string) {
      selected=id;
      showParts(true);
    }
    function refresh() {
      scene.bench(plan,drawer,Array.from(picked.values()),page,select,inspect,take);
      staged.replaceChildren(heading('Picked · '+picked.size));
      if (!picked.size) staged.append(el('p','','Pick a kit or tool to stage it for this build.'));
      picked.forEach((_,name) => staged.append(itemButton(name)));
      for (const [i,node] of Array.from(contents.children).entries()) {
        const item = profile!.drawers[drawer].items[i];
        node.setAttribute('aria-pressed',String(picked.has(item.name)));
        if (!item.eta) node.lastElementChild!.textContent = picked.has(item.name) ? 'Return' : 'Pick';
      }
    }
    function itemButton(name:string, eta?:string) {
      const row = button('',() => {
        if (picked.has(name)) picked.delete(name); else picked.set(name,drawer);
        refresh();
      });
      row.classList.add('bp-pick');
      row.append(el('span','',name),el('span','',eta ? 'Due '+eta : 'Return'));
      row.disabled = !!eta;
      return row;
    }
    function select(i:number) {
      drawer = i;
      Array.from(draws.children).forEach((node,j) => node.setAttribute('aria-pressed',String(i===j)));
      contents.replaceChildren(...(profile!.drawers[i]?.items ?? []).map(item => itemButton(item.name,item.eta)));
      refresh();
    }
    profile.drawers.forEach(({name},i) => draws.append(button(name,()=>select(drawer===i?-1:i))));
    const project = el('div','');
    function tray() {
      const nav = el('div','bp-drawers');
      const prev = button('Previous',()=>{ page--; tray(); refresh(); });
      const next = button('Next',()=>{ page++; tray(); refresh(); });
      prev.disabled = !page;
      next.disabled = (page+1)*8 >= parts.length;
      nav.append(prev,button('All parts',()=>showParts(true)),next);
      project.replaceChildren(heading('Project tray · '+(page*8+1)+'–'+Math.min(parts.length,page*8+8)+' of '+parts.length),nav);
      const names = el('details','');
      names.append(el('summary','','Identify parts · scaled previews'));
      for (const part of parts.slice(page*8,page*8+8)) {
        const row = button(part.label,()=>inspect(part.id));
        row.classList.add('bp-pick');
        names.append(row);
      }
      project.append(names);
    }
    tray();
    workshop.replaceChildren(project,heading('Common drawers'),el('p','','Drag a drawer open or shut. Select a driver, pliers or tape on the bench to use it in Steps.'),draws,contents,staged);
    if (plan.tools.length) workshop.append(heading('Guide tools'),el('p','',plan.tools.join(' · ')));
    workshop.append(heading('At the bench'),el('p','',[profile.printer,...profile.equipment].join('\n')));
    if (steps.length) workshop.append(button('Go to steps',()=>showParts(false)));
    select(drawer);
  }

  function thumbnail(id?: string) {
    const tile = el('span', 'bp-thumb');
    tile.append((id && scene.thumbnail?.(id)) || icon('cube'));
    return tile;
  }

  if (plan.tools.length) {
    const trigger = button('Tools', () => {});
    trigger.classList.add('bp-tools-head');
    trigger.append(el('span', 'bp-count', String(plan.tools.length)));
    const tools = el('div', 'bp-tools');
    for (const tool of plan.tools) tools.append(el('span', '', tool));
    disclosure(trigger, tools);
    instructions.append(trigger, tools);
  }
  if (plan.shopping.trim()) instructions.append(shopping(plan, () => disposed, actions, () => showParts(true)));
  if (!steps.length) instructions.append(el('p', 'bp-empty', 'No assembly steps available.'));

  const rows: HTMLButtonElement[] = [];
  const sections: {root: HTMLElement; expand: (open: boolean) => void}[] = [];
  for (let start = 0; start < steps.length;) {
    const first = steps[start];
    let end = start + 1;
    while (steps[end]?.section === first.section && end < steps.length) end++;
    const root = el('section', 'bp-section');
    const trigger = button('', () => {});
    trigger.classList.add('bp-section-head');
    const size = end - start;
    const track = steps.slice(start, end).find(s => s.tracks.length)?.tracks[0];
    trigger.append(thumbnail(track?.id || first.focus[0] || first.visible[0]), caption(first.section || 'Assembly'), el('span','bp-total',size + (size === 1 ? ' step' : ' steps')));
    const content = el('div', 'bp-steps');
    const section = {root, expand: disclosure(trigger, content)};
    for (let i = start; i < end; i++) {
      const step = steps[i];
      const row = button('', () => { sections[i].expand(true); transport.go(i); if (step.tracks[0]?.print) transport.start(); });
      row.classList.add('bp-row');
      const body = caption(step.title);
      body.append(el('span', 'bp-detail', step.instruction));
      row.append(el('span', 'bp-number', String(i + 1)), body);
      content.append(row);
      rows.push(row);
      sections.push(section);
    }
    root.append(trigger);
    const jobs = steps.slice(start,end).flatMap(s => s.tracks.filter(t => t.print));
    if (jobs.length) {
      const items = parts.filter(p => jobs.some(t => t.id === p.id));
      const line = el('div','bp-actions');
      line.append(actions.fileMenu(items), actions.how(items, () => transport.pause()), actions.shop(items));
      root.append(line);
    }
    root.append(content);
    instructions.append(root);
    start = end;
  }

  const printSteps = new Map<string, number>();
  steps.forEach((step, i) => {
    for (const track of step.tracks) {
      if (track.print && !printSteps.has(track.id)) printSteps.set(track.id, i);
    }
  });
  const groups = new Map<string, HTMLElement>();
  const partButtons = new Map<string, HTMLButtonElement>();
  function populateInventory() {
    if (!parts.length) inventory.append(el('p', 'bp-empty', 'No parts available.'));
    for (const part of parts) {
      let group = groups.get(part.group);
      if (!group) {
        group = el('section', 'bp-group');
        const items = parts.filter(p => p.group === part.group);
        const top = el('div','bp-group-top');
        top.append(el('h3', '', part.group));
        const print = items.find(p => printSteps.has(p.id));
        if (print) top.append(actions.action('View bed', () => showParts(false,printSteps.get(print.id)), 'bp-bed'));
        if (part.category === 'printable' || part.category === 'fabricated') top.append(actions.fileMenu(items));
        group.append(top);
        if (print && items.length > 1) group.append(actions.how(items, () => transport.pause()));
        if (part.category !== 'unclassified') group.append(actions.shop(items));
        groups.set(part.group, group);
        inventory.append(group);
      }
      const row = button('', () => {
        selected = selected === part.id ? undefined : part.id;
        for (const [id, btn] of partButtons) btn.setAttribute('aria-pressed', String(id === selected));
        scene.trays(plan, selected);
      });
      row.setAttribute('aria-pressed', 'false');
      row.classList.add('bp-part');
      const name = caption(part.label, [part.process !== part.group && part.process, part.material].filter(Boolean).join(' · '));
      if (part.quantity > 1) name.firstElementChild!.append(el('span','bp-qty',' × ' + part.quantity));
      if (part.notes) name.append(el('span','bp-meta',part.notes));
      row.append(thumbnail(part.id),name,icon('next'));
      group.append(row);
      partButtons.set(part.id, row);
      const bed = printSteps.get(part.id);
      if (bed !== undefined) {
        const detail = el('div','bp-actions bp-part-actions');
        detail.append(actions.action('View bed', () => showParts(false,bed),'bp-bed'),actions.fileMenu([part]));
        group.append(detail);
      }
    }
  }
  const bom = button('Download BOM', () => downloadBom(plan), 'download');
  bom.classList.add('bp-bom');

  // Independent of guide visibility: even a print-first or partial guide opens assembled.
  const assembled: BuildStep = {
    section: '', title: 'Assembled product', instruction: '', duration: 0, tools: [],
    visible: parts.map(part => part.id), tracks: [], focus: [],
  };
  // Let users distinguish a reduced-size illustration from a job that fits the display bed.
  if (profile) for (const step of steps) {
    const track = step.tracks[0];
    if (!track?.print) continue;
    const part = parts.find(p => p.id === track.id)!;
    const [x,y,z] = part.size.map(n=>n*scene.mmPerUnit);
    if (Math.max(x,z)>256 || y>150) {
      step.warning = [step.warning,'Scaled down for the printer preview. Check actual fit in the slicer.'].filter(Boolean).join(' ');
    }
  }
  const transport = createTransport(steps,(i,t) => {
    if(held)choose();
    controls.hidden=!!steps[i].tracks[0]?.print;
    if (index !== i) {
      if (index >= 0) {
        rows[index].removeAttribute('aria-current');
        if (sections[index] !== sections[i]) {
          sections[index].root.classList.remove('is-active');
          sections[index].expand(false);
        }
      }
      sections[i].root.classList.add('is-active');
      sections[i].expand(true);
      rows[i].setAttribute('aria-current','step');
      for (const [j, section] of sections.entries()) section.root.classList.toggle('is-complete', j < i && section !== sections[i]);
      if (index >= 0 || i !== 0) rows[i].scrollIntoView({block:'center'});
      index = i;
    }
    progress = t;
    scene.frame(steps[i],t);
  },actions.change);

  function showParts(active: boolean, jump?: number, play=true) {
    transport.pause();
    choose();
    workshop.hidden = true;
    benchTab.setAttribute('aria-pressed','false');
    reset.hidden = active;
    if (active) instructions.querySelector<HTMLElement>('.bp-list-menu:popover-open')?.hidePopover();
    instructions.hidden = active;
    inventory.hidden = !active;
    transport.element.hidden = active || !steps.length;
    stepsTab.setAttribute('aria-pressed',String(!active));
    partsTab.setAttribute('aria-pressed',String(active));
    if (active) {
      if (!groups.size) { populateInventory(); inventory.append(bom); }
      for (const [id,btn] of partButtons) btn.setAttribute('aria-pressed',String(id===selected));
      if (selected) partButtons.get(selected)?.scrollIntoView({block:'nearest'});
      scene.trays(plan,selected);
    } else if (index < 0 && jump === undefined) {
      scene.frame(assembled, 0);
    } else {
      transport.go(jump ?? index,jump === undefined ? progress : play ? 0 : 1);
      if (jump !== undefined && play) transport.start();
    }
  }
  host.replaceChildren(header,panel,transport.element,actions.menus);
  // Initialize the workshop before the first frame, but always open on Steps.
  if (profile) showBench();
  showParts(false);
  return () => {
    disposed = true;
    transport.dispose();
    header.remove();
    panel.remove();
    actions.menus.remove();
  };
}
