import type {BuildPart, BuildPlan, BuildStep, ModelPart} from '../../src/ui/build-plan.d.ts';
import {action, toolNames} from './actions.js';
import {billOfMaterials, inventory, layoutTrays, shopping} from './inventory.js';
import {fail, fields, list, number, optional, strings, text} from './validate.js';

// A screw tip sits below the lid it secures, so height alone reverses the
// installation order. Keep inserts in the body and split at closure boundaries.
function closurePhase(part: BuildPart) {
  const name = (part.id + ' ' + part.label).replaceAll('_', ' ');
  if (!/\b(lid|cover)\b/i.test(name) || /\b(insert|nut|gasket|seal|hinge)s?\b/i.test(name)) return 0;
  return /\b(screws?|bolts?|fasteners?|washers?|m\d+(?:[.x]\d+)*)\b/i.test(name) ? 2 : 1;
}

function illustrative(parts: BuildPart[]) {
  const order = [...parts].sort((a, b) => (a.center[1] - a.size[1] / 2) - (b.center[1] - b.size[1] / 2)
    || b.size[0] * b.size[2] - a.size[0] * a.size[2] || a.center[0] - b.center[0]
    || a.center[2] - b.center[2] || a.id.localeCompare(b.id));
  const count = Math.ceil(parts.length / 36);
  const span = Math.max(1e-6, ...order.map(p => Math.max(...p.size)));
  const lift = Math.max(...order.map(p => p.center[1] + p.size[1] / 2)) + span * .25;
  const steps: unknown[] = [{section: 'Preparation', title: 'Check the parts',
    instruction: 'Compare the parts with the model. Confirm materials, orientation and joining methods before building.',
    actions: order.map((p, i) => ({type: 'move', part: p.id, highlight: false,
      offsets: [[0, 0, 0], [0, span * .4 * (i + 1) / order.length, 0], [0, 0, 0]]}))}];
  for (const p of order.filter(p => p.process === 'Filament print' && p.size[1] > 0)) {
    const name = p.label.replaceAll('_',' ');
    steps.push({section: 'Make the ' + name, title: 'Print the ' + name, duration: 16,
      instruction: [p.material, 'Watch the nozzle trace each cross-section and build up the walls. Verify orientation, supports and settings in your slicer.'].filter(Boolean).join('\n\n'),
      actions: [{type: 'print', part: p.id}]});
  }
  const phases = [0, 1, 2].map(phase => order.filter(p => closurePhase(p) === phase));
  const groups: BuildPart[][] = [];
  for (const phase of phases) {
    for (let i = 0; i < phase.length; i += count) groups.push(phase.slice(i, i + count));
  }
  for (const [i, group] of groups.entries()) {
    steps.push({section: 'Illustrative placement', hide: i ? [] : order.filter(p => !group.includes(p)).map(p => p.id), title: `Place ${group[0].label}${group.length > 1 ? ` + ${group.length - 1}` : ''}`,
      instruction: `Review the final position of ${group.map(p => p.label).join(', ')}. Check the approach for obstructions.`,
      actions: group.map(p => ({type: 'insert', part: p.id, from: [0, lift - p.center[1] + p.size[1] / 2, 0]}))});
  }
  steps.push({section: 'Review', title: 'Check the assembly',
    instruction: 'Inspect all interfaces and confirm nothing is missing. Verify fits and fasteners against the design.'});
  return steps;
}

export function compileGuide(parts: ModelPart[], source?: unknown): BuildPlan {
  const generated = source === undefined;
  const guide = fields(generated ? {version: 1} : source, 'root', 'version parts supplies tools initial prep steps');
  if (guide.version !== 1) fail('version', 'expected 1');
  const items = inventory(parts, guide.parts);
  const byId = new Map(items.map(p => [p.id, p]));
  const ids = new Set(byId.keys());
  const visible = new Set(strings(guide.initial, 'initial', ids));
  const tools = new Set(strings(guide.tools, 'tools'));
  const supplies = strings(guide.supplies, 'supplies');
  const steps: BuildStep[] = [];
  let totalReferences = 0;
  function append(value: unknown, path: string, section: string) {
    const s = fields(value, path, 'section title instruction warning tools duration show hide focus mode actions');
    const show = strings(s.show, `${path}.show`, ids);
    const hide = new Set(strings(s.hide, `${path}.hide`, ids));
    for (const id of hide) visible.delete(id);
    for (const id of show) {
      if (hide.has(id)) fail(path, `cannot show and hide ${id}`);
      visible.add(id);
    }
    const mode = optional(s.mode, `${path}.mode`) ?? 'parallel';
    if (mode !== 'parallel' && mode !== 'sequence') fail(`${path}.mode`, 'expected parallel or sequence');
    const actions = s.actions === undefined ? [] : list(s.actions, `${path}.actions`, 1);
    const stepTools = new Set(strings(s.tools, `${path}.tools`));
    const active = new Set<string>();
    const removed: string[] = [];
    const sequence = mode === 'sequence';
    const tracks = actions.map((v, i) => {
      const at = `${path}.actions[${i}]`;
      const {track, remove} = action(v, at, byId, sequence ? i / actions.length : 0, sequence ? (i + 1) / actions.length : 1);
      const {id, tool} = track;
      if (active.has(id)) fail(at, `one track per part per step: ${id}`);
      if (hide.has(id)) fail(at, `cannot animate hidden part ${id}`);
      active.add(id);
      if (!track.print) visible.add(id);
      if (remove) removed.push(id);
      if (tool) stepTools.add(toolNames[tool]);
      return track;
    });
    const print = tracks.find(track => track.print);
    if (print && tracks.length !== 1) fail(path, 'use one part per printer step');
    if (print) stepTools.add('Printer');
    for (const tool of stepTools) tools.add(tool);
    const focus = print ? [print.id] : s.focus === undefined ? [...new Set([...active, ...show])] : strings(s.focus, `${path}.focus`, visible);
    totalReferences += visible.size;
    if (totalReferences > 500_000 || steps.length >= 2000) fail(path, 'guide too large; split into subassemblies');
    steps.push({section: optional(s.section, `${path}.section`) ?? section, title: text(s.title, `${path}.title`),
      instruction: text(s.instruction, `${path}.instruction`), warning: optional(s.warning, `${path}.warning`),
      duration: s.duration === undefined ? (print ? 14 : 3) : number(s.duration, `${path}.duration`, 0.1, 3600),
      tools: [...stepTools], visible: print ? [print.id] : [...visible], tracks, focus});
    for (const id of removed) visible.delete(id);
  }
  if (guide.prep !== undefined) list(guide.prep, 'prep').forEach((s, i) => append(s, `prep[${i}]`, 'Preparation'));
  const main = generated ? illustrative(items) : list(guide.steps, 'steps', 1);
  main.forEach((s, i) => append(s, `steps[${i}]`, 'Assembly'));
  for (const item of items) item.process ||= 'Buy';
  layoutTrays(items);
  items.sort((a,b) => Number(b.process === 'Filament print') - Number(a.process === 'Filament print') || a.process.localeCompare(b.process));
  return {generated, parts: items, bom: billOfMaterials(items), steps, tools: [...tools], shopping: shopping(items, supplies, [...tools])};
}
