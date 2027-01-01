import type {BuildPart, BuildTrack, Vec} from '../../src/ui/build-plan.d.ts';
import {fail, fields, list, number, text, vec} from './validate.js';

type Tool = NonNullable<BuildTrack['tool']>;
const cues: Record<string, Tool | undefined> = {
  insert: undefined, move: undefined, rotate: undefined, remove: undefined,
  fasten: 'driver', glue: 'glue', route: 'probe', inspect: 'probe', print: 'nozzle', cut: 'cutter',
};
export const toolNames: Record<Tool, string> = {
  driver: 'Driver', glue: 'Glue applicator', nozzle: 'Printer', cutter: 'Cutter', probe: 'Probe',
};

function points(value: unknown, path: string, min: number) {
  return list(value, path, min).map((v, i) => vec(v, `${path}[${i}]`));
}

export function action(value: unknown, path: string, parts: Map<string, BuildPart>, start: number, end: number) {
  const a = fields(value, path, 'type part from to offsets axis degrees tool toolPath start end highlight');
  const type = text(a.type, `${path}.type`);
  if (!Object.hasOwn(cues, type)) fail(`${path}.type`, `unknown action ${type}`);
  const id = text(a.part, `${path}.part`);
  const part = parts.get(id);
  if (!part) fail(`${path}.part`, `unknown part ${id}`);
  const remove = type === 'remove';
  const origin: Vec = [0, 0, 0];
  const lift: Vec = [0, Math.max(...part.size, 1e-6) * 1.5, 0];
  if (a.offsets !== undefined && (a.from !== undefined || a.to !== undefined)) fail(path, 'use offsets or from/to');
  if (a.to !== undefined && !remove) fail(path, 'only remove accepts to');
  if (a.from !== undefined && remove) fail(path, 'remove starts assembled');
  const from = a.from !== undefined ? vec(a.from, `${path}.from`) :
    type === 'insert' || type === 'move' ? lift : origin;
  const to = a.to !== undefined ? vec(a.to, `${path}.to`) : remove ? lift : origin;
  const offsets = a.offsets === undefined ? [from, to] : points(a.offsets, `${path}.offsets`, 2);
  if (offsets[remove ? 0 : offsets.length - 1].some(Boolean))
    fail(`${path}.offsets`, remove ? 'must start at zero' : 'must end at zero');
  const axis: Vec = a.axis === undefined ? [0, 1, 0] : vec(a.axis, `${path}.axis`);
  const length = Math.hypot(...axis);
  if (!length || !Number.isFinite(length)) fail(`${path}.axis`, 'expected nonzero direction');
  const degrees = a.degrees === undefined ? (type === 'rotate' ? 90 : type === 'fasten' ? 720 : 0)
    : number(a.degrees, `${path}.degrees`);
  if ((a.start === undefined) !== (a.end === undefined)) fail(path, 'provide both start and end');
  if (a.start !== undefined) {
    start = number(a.start, `${path}.start`, 0, 1);
    end = number(a.end, `${path}.end`, 0, 1);
    if (start >= end) fail(path, 'start must precede end');
  }
  if (a.highlight !== undefined && typeof a.highlight !== 'boolean') fail(`${path}.highlight`, 'expected boolean');
  const track: BuildTrack = {id, offsets, axis: axis.map(x => x / length) as Vec, degrees, start, end,
    highlight: a.highlight !== false};
  if (type === 'print') {
    if (part.category !== 'unclassified' && part.category !== 'printable') fail(path, 'print requires printable category');
    part.category = 'printable';
    const [x, height, z] = part.size;
    if (height <= 0) fail(path, 'print needs a solid with positive height');
    track.print = {bed: Math.max(x / .8, z / .8, height / .58), layers: 36,
      color: /charcoal|black/i.test(part.material ?? '') ? 0x424852 : 0xff8531};
    if (!part.process) part.process = 'Filament print';
  }
  const tool = a.tool === false ? undefined : a.tool === undefined ? cues[type] : text(a.tool, `${path}.tool`);
  if (tool) {
    if (!Object.hasOwn(toolNames, tool)) fail(`${path}.tool`, 'unknown tool');
    track.tool = tool as Tool;
    const [x, y] = part.size;
    track.toolPath = a.toolPath !== undefined ? points(a.toolPath, `${path}.toolPath`, 1)
      : tool === 'driver' ? offsets.map(([dx, dy, dz]): Vec => [dx, dy + y / 2, dz]) : [[-x / 2, y / 2, 0], [x / 2, y / 2, 0]];
  } else if (a.toolPath !== undefined) fail(`${path}.toolPath`, 'requires tool');
  return {track, remove};
}
