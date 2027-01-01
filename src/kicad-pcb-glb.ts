/**
 * Native KiCad (.kicad_pcb) S-expression parser, realistic 3D GLB compiler
 * (with real STEP 3D component models from KiCad / standard_parts libraries,
 * copper PCB traces, solder pads, stitched vias, and white silkscreen),
 * and companion electronics artifact collector.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

type SExpr = string | SExpr[];

export interface ParsedPcbPad {
  num: string;
  x: number;
  y: number;
  sx: number;
  sy: number;
  drill?: number;
  net: string;
  layer: string;
}

export interface ParsedSilkLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
}

export interface ParsedPcbFootprint {
  ref: string;
  value: string;
  footprint: string;
  layer: string;
  x: number;
  y: number;
  rot: number;
  pads: ParsedPcbPad[];
  silkLines: ParsedSilkLine[];
  modelPaths: string[];
}

export interface ParsedPcbTrack {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
  layer: string;
}

export interface ParsedPcbVia {
  x: number;
  y: number;
  size: number;
  drill: number;
}

export interface ParsedPcbKeepout {
  name: string;
  layers: string[];
  points: Array<[number, number]>;
}

export interface ParsedKicadPcb {
  thicknessMm: number;
  copperLayers: string[];
  outline: {originX: number; originY: number; width: number; height: number};
  footprints: ParsedPcbFootprint[];
  tracks: ParsedPcbTrack[];
  vias: ParsedPcbVia[];
  keepouts: ParsedPcbKeepout[];
  nets: Array<{id: number; name: string}>;
}

export interface ElectronicsSummary {
  projectRoot: string;
  pcb?: {
    fileName: string;
    thicknessMm: number;
    copperLayers: string[];
    outlineMm: {originX: number; originY: number; width: number; height: number};
    footprints: Array<{
      ref: string;
      value: string;
      footprint: string;
      layer: string;
      x: number;
      y: number;
      rot: number;
      padCount: number;
    }>;
    nets: string[];
    keepoutCount: number;
    druRules?: string[];
  };
  diagnostics?: {
    source: string;
    ercErrors: number;
    ercWarnings: number;
    drcErrors: number;
    drcWarnings: number;
    unconnected: number;
    total: number;
    byType: Record<string, number>;
    items: Array<{
      source: string;
      type: string;
      severity: string;
      description: string;
      sheet?: string;
      items?: Array<{
        description?: string;
        net?: string;
        layer?: string;
        pos_mm?: {x: number; y: number};
      }>;
    }>;
  };
  wiring?: {
    physical?: Record<string, unknown>;
    wireCount: number;
    connectorCount: number;
    errors: number;
    maxVoltageDropPct: number;
    svg?: string;
    wires: Array<{
      id: string;
      from_pin: string;
      to_pin: string;
      awg: number;
      length_m: number;
      current_a: number;
      voltage_v: number;
      voltage_drop_pct: number;
      status: string;
      label: string;
    }>;
    diagnostics: Array<{type: string; severity: string; description: string}>;
  };
  rf?: Record<string, {value: number; unit: string}>;
  spice?: {
    measurements: Record<string, number>;
    operatingPoint: Record<string, number>;
  };
  antenna?: Record<string, {value: number; unit: string}>;
  traveler?: {
    travelerId: string;
    steps: Array<{
      step_id: string;
      requirement_id: string;
      description: string;
      instrument_label: string;
      instructions: string;
    }>;
  };
  circuit?: {
    pcbSvg?: string;
    schematicSvg?: string;
    pcbFile?: string;
    schematicFile?: string;
  };
  farfield?: {
    solver: string;
    frequency_ghz: number;
    peak_gain_dbi: number;
    directivity_dbi: number;
    s11_min_db: number;
    vswr_min: number;
    radiation_efficiency: number;
    theta_deg: number[];
    phi_deg: number[];
    gain_dbi: number[][];
  };
}

// ---------------------------------------------------------------------------
// KiCad S-expression parser
// ---------------------------------------------------------------------------

function parseSExpr(text: string): SExpr[] {
  const tokens: string[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '"') {
      let buf = '"';
      i++;
      while (i < n) {
        const c = text[i];
        buf += c;
        if (c === '\\' && i + 1 < n) {
          i++;
          buf += text[i];
        } else if (c === '"') {
          i++;
          break;
        }
        i++;
      }
      tokens.push(buf);
      continue;
    }
    const start = i;
    while (i < n && !/\s|[()]/.test(text[i])) i++;
    tokens.push(text.slice(start, i));
  }

  const stack: SExpr[][] = [[]];
  for (const tok of tokens) {
    if (tok === '(') {
      const node: SExpr[] = [];
      stack[stack.length - 1].push(node);
      stack.push(node);
    } else if (tok === ')') {
      if (stack.length > 1) stack.pop();
    } else if (tok.startsWith('"') && tok.endsWith('"') && tok.length >= 2) {
      stack[stack.length - 1].push(
        tok.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
      );
    } else {
      stack[stack.length - 1].push(tok);
    }
  }
  return stack[0];
}

function children(node: SExpr[], tag: string): SExpr[][] {
  const out: SExpr[][] = [];
  for (let i = 1; i < node.length; i++) {
    const c = node[i];
    if (Array.isArray(c) && c.length > 0 && c[0] === tag) out.push(c);
  }
  return out;
}

function firstChild(node: SExpr[], tag: string): SExpr[] | undefined {
  for (let i = 1; i < node.length; i++) {
    const c = node[i];
    if (Array.isArray(c) && c.length > 0 && c[0] === tag) return c;
  }
  return undefined;
}

function atom(v: SExpr | undefined): string {
  return typeof v === 'string' ? v : '';
}

function num(v: SExpr | undefined, fallback = 0): number {
  const parsed = Number(atom(v));
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function parseKicadPcb(text: string): ParsedKicadPcb {
  const trees = parseSExpr(text);
  const root = trees.find(
    (t): t is SExpr[] => Array.isArray(t) && t[0] === 'kicad_pcb',
  );
  if (!root) throw new Error('Not a valid KiCad .kicad_pcb file');

  const genNode = firstChild(root, 'general');
  const thickNode = genNode ? firstChild(genNode, 'thickness') : undefined;
  const thicknessMm = thickNode ? num(thickNode[1], 1.6) : 1.6;

  const copperLayers: string[] = [];
  const layersNode = firstChild(root, 'layers');
  if (layersNode) {
    for (let i = 1; i < layersNode.length; i++) {
      const entry = layersNode[i];
      if (
        Array.isArray(entry) &&
        entry.length >= 3 &&
        ['signal', 'power', 'mixed'].includes(atom(entry[2]))
      ) {
        copperLayers.push(atom(entry[1]));
      }
    }
  }

  const nets: Array<{id: number; name: string}> = [];
  for (const n of children(root, 'net')) {
    const name = atom(n[2]);
    if (name) nets.push({id: num(n[1], 0), name});
  }

  const xs: number[] = [];
  const ys: number[] = [];
  for (const tag of ['gr_line', 'gr_rect']) {
    for (const item of children(root, tag)) {
      const lyr = firstChild(item, 'layer');
      if (lyr && atom(lyr[1]) === 'Edge.Cuts') {
        const s = firstChild(item, 'start');
        const e = firstChild(item, 'end');
        if (s) {
          xs.push(num(s[1]));
          ys.push(num(s[2]));
        }
        if (e) {
          xs.push(num(e[1]));
          ys.push(num(e[2]));
        }
      }
    }
  }
  for (const poly of children(root, 'gr_poly')) {
    const lyr = firstChild(poly, 'layer');
    if (lyr && atom(lyr[1]) === 'Edge.Cuts') {
      const pts = firstChild(poly, 'pts');
      if (pts) {
        for (const xy of children(pts, 'xy')) {
          xs.push(num(xy[1]));
          ys.push(num(xy[2]));
        }
      }
    }
  }

  const minX = xs.length ? Math.min(...xs) : 0;
  const maxX = xs.length ? Math.max(...xs) : 50;
  const minY = ys.length ? Math.min(...ys) : 0;
  const maxY = ys.length ? Math.max(...ys) : 40;
  const outline = {
    originX: minX,
    originY: minY,
    width: Math.max(5, maxX - minX),
    height: Math.max(5, maxY - minY),
  };

  const footprints: ParsedPcbFootprint[] = [];
  for (const fp of children(root, 'footprint')) {
    const fpName = atom(fp[1]);
    const lyrNode = firstChild(fp, 'layer');
    const layer = lyrNode ? atom(lyrNode[1]) || 'F.Cu' : 'F.Cu';
    const atNode = firstChild(fp, 'at');
    const x = atNode ? num(atNode[1]) : 0;
    const y = atNode ? num(atNode[2]) : 0;
    const rot = atNode && atNode.length >= 4 ? num(atNode[3]) : 0;

    let ref = '';
    let value = '';
    for (const prop of children(fp, 'property')) {
      const k = atom(prop[1]);
      if (k === 'Reference') ref = atom(prop[2]);
      else if (k === 'Value') value = atom(prop[2]);
    }
    for (const ft of children(fp, 'fp_text')) {
      const k = atom(ft[1]).toLowerCase();
      if (k === 'reference' && !ref) ref = atom(ft[2]);
      else if (k === 'value' && !value) value = atom(ft[2]);
    }

    const pads: ParsedPcbPad[] = [];
    for (const p of children(fp, 'pad')) {
      const pAt = firstChild(p, 'at');
      const pSize = firstChild(p, 'size');
      const pDrill = firstChild(p, 'drill');
      const pNet = firstChild(p, 'net');
      const pLayers = firstChild(p, 'layers');
      pads.push({
        num: atom(p[1]),
        x: pAt ? num(pAt[1]) : 0,
        y: pAt ? num(pAt[2]) : 0,
        sx: pSize ? num(pSize[1], 0.9) : 0.9,
        sy: pSize ? num(pSize[2], 0.9) : 0.9,
        drill: pDrill ? num(pDrill[1]) : undefined,
        net: pNet ? atom(pNet[2]) : '',
        layer: pLayers ? atom(pLayers[1]) : layer,
      });
    }

    const silkLines: ParsedSilkLine[] = [];
    for (const fl of children(fp, 'fp_line')) {
      const lyr = firstChild(fl, 'layer');
      if (lyr && atom(lyr[1]).includes('SilkS')) {
        const s = firstChild(fl, 'start');
        const e = firstChild(fl, 'end');
        const st = firstChild(fl, 'stroke');
        const wNode = st ? firstChild(st, 'width') : firstChild(fl, 'width');
        if (s && e) {
          silkLines.push({
            x1: num(s[1]),
            y1: num(s[2]),
            x2: num(e[1]),
            y2: num(e[2]),
            width: wNode ? num(wNode[1], 0.15) : 0.15,
          });
        }
      }
    }

    const modelPaths: string[] = [];
    for (const m of children(fp, 'model')) {
      const mp = atom(m[1]);
      if (mp) modelPaths.push(mp);
    }

    footprints.push({
      ref: ref || `FP_${footprints.length + 1}`,
      value,
      footprint: fpName,
      layer,
      x,
      y,
      rot,
      pads,
      silkLines,
      modelPaths,
    });
  }

  const tracks: ParsedPcbTrack[] = [];
  for (const seg of children(root, 'segment')) {
    const s = firstChild(seg, 'start');
    const e = firstChild(seg, 'end');
    const w = firstChild(seg, 'width');
    const lyr = firstChild(seg, 'layer');
    if (s && e) {
      tracks.push({
        x1: num(s[1]),
        y1: num(s[2]),
        x2: num(e[1]),
        y2: num(e[2]),
        width: w ? num(w[1], 0.25) : 0.25,
        layer: lyr ? atom(lyr[1]) : 'F.Cu',
      });
    }
  }

  const vias: ParsedPcbVia[] = [];
  for (const v of children(root, 'via')) {
    const at = firstChild(v, 'at');
    const sz = firstChild(v, 'size');
    const dr = firstChild(v, 'drill');
    if (at) {
      vias.push({
        x: num(at[1]),
        y: num(at[2]),
        size: sz ? num(sz[1], 0.7) : 0.7,
        drill: dr ? num(dr[1], 0.35) : 0.35,
      });
    }
  }

  const keepouts: ParsedPcbKeepout[] = [];
  for (const z of children(root, 'zone')) {
    if (!firstChild(z, 'keepout')) continue;
    const zName = firstChild(z, 'name');
    const zLayers = firstChild(z, 'layers') || firstChild(z, 'layer');
    const poly = firstChild(z, 'polygon');
    const ptsNode = poly ? firstChild(poly, 'pts') : undefined;
    const points: Array<[number, number]> = [];
    if (ptsNode) {
      for (const xy of children(ptsNode, 'xy')) {
        points.push([num(xy[1]), num(xy[2])]);
      }
    }
    if (points.length >= 3) {
      keepouts.push({
        name: zName ? atom(zName[1]) : `keepout_${keepouts.length + 1}`,
        layers: zLayers ? zLayers.slice(1).map(atom) : ['F.Cu'],
        points,
      });
    }
  }

  return {thicknessMm, copperLayers, outline, footprints, tracks, vias, keepouts, nets};
}

// ---------------------------------------------------------------------------
// KiCad + Standard Parts STEP 3D model resolver & OpenCASCADE cache
// ---------------------------------------------------------------------------

interface CachedStepMesh {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  color: [number, number, number];
}

const stepModelCache = new Map<string, CachedStepMesh[] | null>();

function kicad3dModelRoots(projectRoot?: string): string[] {
  const roots: string[] = [];
  if (projectRoot) {
    roots.push(path.join(projectRoot, 'parts'));
    roots.push(path.join(projectRoot, 'electronics'));
  }
  for (const envKey of ['KICAD10_3DMODEL_DIR', 'KICAD9_3DMODEL_DIR', 'KICAD8_3DMODEL_DIR', 'KICAD_3DMODEL_DIR']) {
    const val = process.env[envKey]?.trim();
    if (val && fs.existsSync(val)) roots.push(val);
  }
  for (const def of [
    '/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels',
    '/usr/share/kicad/3dmodels',
  ]) {
    if (fs.existsSync(def) && !roots.includes(def)) roots.push(def);
  }
  return roots;
}

function resolveFootprintStepFile(
  fp: ParsedPcbFootprint,
  roots: string[],
): string | null {
  // 1. Explicit (model ...) path inside footprint
  for (const raw of fp.modelPaths) {
    const stripped = raw.replace(/^\$\{[^}]+\}\/?/, '');
    if (path.isAbsolute(raw) && fs.existsSync(raw) && /\.st(e)?p$/i.test(raw)) {
      return raw;
    }
    for (const root of roots) {
      const cand = path.join(root, stripped);
      if (fs.existsSync(cand) && /\.st(e)?p$/i.test(cand)) return cand;
    }
  }

  // 2. Match Lib:FootprintName -> <Lib>.3dshapes/<FootprintName>*.step
  if (fp.footprint.includes(':')) {
    const [libName, modName] = fp.footprint.split(':', 2);
    for (const root of roots) {
      const shapeDir = path.join(root, `${libName}.3dshapes`);
      if (!fs.existsSync(shapeDir) || !fs.statSync(shapeDir).isDirectory()) continue;
      const exact = path.join(shapeDir, `${modName}.step`);
      if (fs.existsSync(exact)) return exact;
      // Prefix fallback (e.g. JST_XH_B3B-XH-A -> JST_XH_B3B-XH-A_1x03_P2.50mm_Vertical.step)
      try {
        const files = fs.readdirSync(shapeDir);
        const pref = files.find(
          f => f.toLowerCase().startsWith(modName.toLowerCase()) && /\.st(e)?p$/i.test(f),
        );
        if (pref) return path.join(shapeDir, pref);
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function loadStepModelMeshes(occt: any, stepPath: string): CachedStepMesh[] | null {
  if (stepModelCache.has(stepPath)) return stepModelCache.get(stepPath) ?? null;
  try {
    const raw = fs.readFileSync(stepPath);
    const res = occt.ReadStepFile(new Uint8Array(raw), {
      linearUnit: 'meter',
      linearDeflectionType: 'bounding_box_ratio',
      linearDeflection: 0.015,
      angularDeflection: 0.6,
    });
    if (!res?.success || !Array.isArray(res.meshes) || res.meshes.length === 0) {
      stepModelCache.set(stepPath, null);
      return null;
    }
    const meshes: CachedStepMesh[] = [];
    for (const m of res.meshes) {
      const posArr = m?.attributes?.position?.array;
      const idxArr = m?.index?.array;
      if (!posArr || !idxArr || posArr.length < 9 || idxArr.length < 3) continue;
      const positions = new Float32Array(posArr);
      const normRaw = m?.attributes?.normal?.array;
      const normals =
        normRaw && normRaw.length === positions.length
          ? new Float32Array(normRaw)
          : new Float32Array(positions.length);
      if (!normRaw || normRaw.length !== positions.length) {
        // Compute flat vertex normals fallback
        for (let i = 0; i < idxArr.length; i += 3) {
          const i0 = idxArr[i] * 3;
          const i1 = idxArr[i + 1] * 3;
          const i2 = idxArr[i + 2] * 3;
          const ux = positions[i1] - positions[i0];
          const uy = positions[i1 + 1] - positions[i0 + 1];
          const uz = positions[i1 + 2] - positions[i0 + 2];
          const vx = positions[i2] - positions[i0];
          const vy = positions[i2 + 1] - positions[i0 + 1];
          const vz = positions[i2 + 2] - positions[i0 + 2];
          const nx = uy * vz - uz * vy;
          const ny = uz * vx - ux * vz;
          const nz = ux * vy - uy * vx;
          const len = Math.hypot(nx, ny, nz) || 1;
          for (const k of [i0, i1, i2]) {
            normals[k] = nx / len;
            normals[k + 1] = ny / len;
            normals[k + 2] = nz / len;
          }
        }
      }
      const c = Array.isArray(m.color) && m.color.length >= 3
        ? ([
            m.color[0] > 1 ? m.color[0] / 255 : m.color[0],
            m.color[1] > 1 ? m.color[1] / 255 : m.color[1],
            m.color[2] > 1 ? m.color[2] / 255 : m.color[2],
          ] as [number, number, number])
        : ([0.65, 0.67, 0.7] as [number, number, number]);
      meshes.push({
        positions,
        normals,
        indices: new Uint32Array(idxArr),
        color: c,
      });
    }
    stepModelCache.set(stepPath, meshes.length ? meshes : null);
    return meshes.length ? meshes : null;
  } catch {
    stepModelCache.set(stepPath, null);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Minimal procedural 3D mesh builder -> glTF 2.0 Binary (GLB)
// ---------------------------------------------------------------------------

interface PrimMesh {
  positions: number[];
  normals: number[];
  indices: number[];
  materialIndex: number;
}

interface PartGroup {
  name: string;
  prims: PrimMesh[];
}

function makePrim(materialIndex: number): PrimMesh {
  return {positions: [], normals: [], indices: [], materialIndex};
}

// Crisp vector stroke font (5x7 grid, 0..1 normalized) for PCB silkscreen labels
const STROKE_FONT: Record<string, Array<[number, number, number, number]>> = {
  '0': [[0,0,1,0],[1,0,1,1],[1,1,0,1],[0,1,0,0],[0,0,1,1]],
  '1': [[0.25,0.8,0.55,1],[0.55,1,0.55,0],[0.2,0,0.9,0]],
  '2': [[0,0.85,0.2,1],[0.2,1,0.8,1],[0.8,1,1,0.8],[1,0.8,0,0],[0,0,1,0]],
  '3': [[0,1,1,1],[1,1,1,0.55],[1,0.55,0.25,0.55],[1,0.55,1,0],[1,0,0,0]],
  '4': [[0,1,0,0.45],[0,0.45,1,0.45],[0.75,1,0.75,0]],
  '5': [[1,1,0,1],[0,1,0,0.55],[0,0.55,0.85,0.55],[0.85,0.55,1,0.4],[1,0.4,1,0.1],[1,0.1,0.8,0],[0.8,0,0,0]],
  '6': [[0.9,1,0.15,1],[0.15,1,0,0.7],[0,0.7,0,0],[0,0,1,0],[1,0,1,0.5],[1,0.5,0,0.5]],
  '7': [[0,1,1,1],[1,1,0.35,0]],
  '8': [[0,0,1,0],[1,0,1,1],[1,1,0,1],[0,1,0,0],[0,0.52,1,0.52]],
  '9': [[1,0.5,0,0.5],[0,0.5,0,1],[0,1,1,1],[1,1,1,0],[1,0,0.15,0]],
  A: [[0,0,0.5,1],[0.5,1,1,0],[0.2,0.38,0.8,0.38]],
  B: [[0,0,0,1],[0,1,0.8,1],[0.8,1,0.95,0.75],[0.95,0.75,0.8,0.52],[0,0.52,0.8,0.52],[0.8,0.52,1,0.3],[1,0.3,0.8,0],[0.8,0,0,0]],
  C: [[1,0.85,0.8,1],[0.8,1,0.2,1],[0.2,1,0,0.75],[0,0.75,0,0.25],[0,0.25,0.2,0],[0.2,0,0.8,0],[0.8,0,1,0.15]],
  D: [[0,0,0,1],[0,1,0.7,1],[0.7,1,1,0.7],[1,0.7,1,0.3],[1,0.3,0.7,0],[0.7,0,0,0]],
  E: [[1,1,0,1],[0,1,0,0],[0,0,1,0],[0,0.52,0.75,0.52]],
  F: [[1,1,0,1],[0,1,0,0],[0,0.52,0.75,0.52]],
  G: [[1,0.85,0.8,1],[0.8,1,0.2,1],[0.2,1,0,0.75],[0,0.75,0,0.25],[0,0.25,0.2,0],[0.2,0,1,0],[1,0,1,0.48],[1,0.48,0.55,0.48]],
  H: [[0,0,0,1],[1,0,1,1],[0,0.52,1,0.52]],
  I: [[0.2,1,0.8,1],[0.5,1,0.5,0],[0.2,0,0.8,0]],
  J: [[0.2,1,1,1],[0.75,1,0.75,0.2],[0.75,0.2,0.5,0],[0.5,0,0.15,0],[0.15,0,0,0.25]],
  K: [[0,0,0,1],[1,1,0,0.48],[0.25,0.6,1,0]],
  L: [[0,1,0,0],[0,0,1,0]],
  M: [[0,0,0,1],[0,1,0.5,0.42],[0.5,0.42,1,1],[1,1,1,0]],
  N: [[0,0,0,1],[0,1,1,0],[1,0,1,1]],
  O: [[0.15,0,0.85,0],[0.85,0,1,0.2],[1,0.2,1,0.8],[1,0.8,0.85,1],[0.85,1,0.15,1],[0.15,1,0,0.8],[0,0.8,0,0.2],[0,0.2,0.15,0]],
  P: [[0,0,0,1],[0,1,0.85,1],[0.85,1,1,0.78],[1,0.78,0.85,0.52],[0.85,0.52,0,0.52]],
  Q: [[0.15,0,0.85,0],[0.85,0,1,0.2],[1,0.2,1,0.8],[1,0.8,0.85,1],[0.85,1,0.15,1],[0.15,1,0,0.8],[0,0.8,0,0.2],[0,0.2,0.15,0],[0.6,0.3,1,0]],
  R: [[0,0,0,1],[0,1,0.85,1],[0.85,1,1,0.78],[1,0.78,0.85,0.52],[0.85,0.52,0,0.52],[0.5,0.52,1,0]],
  S: [[1,0.85,0.8,1],[0.8,1,0.2,1],[0.2,1,0,0.8],[0,0.8,0,0.62],[0,0.62,1,0.38],[1,0.38,1,0.18],[1,0.18,0.8,0],[0.8,0,0.2,0],[0.2,0,0,0.18]],
  T: [[0,1,1,1],[0.5,1,0.5,0]],
  U: [[0,1,0,0.2],[0,0.2,0.2,0],[0.2,0,0.8,0],[0.8,0,1,0.2],[1,0.2,1,1]],
  V: [[0,1,0.5,0],[0.5,0,1,1]],
  W: [[0,1,0.2,0],[0.2,0,0.5,0.55],[0.5,0.55,0.8,0],[0.8,0,1,1]],
  X: [[0,1,1,0],[0,0,1,1]],
  Y: [[0,1,0.5,0.5],[1,1,0.5,0.5],[0.5,0.5,0.5,0]],
  Z: [[0,1,1,1],[1,1,0,0],[0,0,1,0]],
  '-': [[0.15,0.5,0.85,0.5]],
  '_': [[0,0,1,0]],
  '.': [[0.42,0,0.58,0.14]],
  '/': [[0.1,0,0.9,1]],
  '+': [[0.5,0.2,0.5,0.8],[0.15,0.5,0.85,0.5]],
};

function addSilkscreenText(
  prim: PrimMesh,
  text: string,
  cx: number,
  cy: number,
  cz: number,
  charHeight: number,
  strokeWidth: number,
  rotZRad = 0,
): void {
  const clean = text.toUpperCase().trim();
  if (!clean) return;
  const charW = charHeight * 0.62;
  const advance = charHeight * 0.86;
  const totalW = (clean.length - 1) * advance + charW;
  const startX = -totalW / 2;
  const startY = -charHeight / 2;
  const cos = Math.cos(rotZRad);
  const sin = Math.sin(rotZRad);

  for (let i = 0; i < clean.length; i++) {
    const strokes = STROKE_FONT[clean[i]];
    if (!strokes) continue;
    const ox = startX + i * advance;
    for (const [x1n, y1n, x2n, y2n] of strokes) {
      const lx1 = ox + x1n * charW;
      const ly1 = startY + y1n * charHeight;
      const lx2 = ox + x2n * charW;
      const ly2 = startY + y2n * charHeight;
      const gx1 = cx + lx1 * cos - ly1 * sin;
      const gy1 = cy + lx1 * sin + ly1 * cos;
      const gx2 = cx + lx2 * cos - ly2 * sin;
      const gy2 = cy + lx2 * sin + ly2 * cos;
      const len = Math.hypot(gx2 - gx1, gy2 - gy1);
      if (len < 1e-7) continue;
      addBox(
        prim,
        (gx1 + gx2) / 2,
        (gy1 + gy2) / 2,
        cz,
        len + strokeWidth * 0.4,
        strokeWidth,
        0.000045,
        Math.atan2(gy2 - gy1, gx2 - gx1),
      );
    }
  }
}

function addBox(
  prim: PrimMesh,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  rotZRad = 0,
): void {
  const hx = sx / 2;
  const hy = sy / 2;
  const hz = sz / 2;
  const cos = Math.cos(rotZRad);
  const sin = Math.sin(rotZRad);
  const xf = (lx: number, ly: number, lz: number): [number, number, number] => [
    cx + lx * cos - ly * sin,
    cy + lx * sin + ly * cos,
    cz + lz,
  ];
  const nf = (nx: number, ny: number, nz: number): [number, number, number] => [
    nx * cos - ny * sin,
    nx * sin + ny * cos,
    nz,
  ];

  const faces: Array<{n: [number, number, number]; v: Array<[number, number, number]>}> = [
    {n: [0, 0, 1], v: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]},
    {n: [0, 0, -1], v: [[-hx, hy, -hz], [hx, hy, -hz], [hx, -hy, -hz], [-hx, -hy, -hz]]},
    {n: [0, 1, 0], v: [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]},
    {n: [0, -1, 0], v: [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]},
    {n: [1, 0, 0], v: [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]},
    {n: [-1, 0, 0], v: [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]},
  ];
  for (const f of faces) {
    const base = prim.positions.length / 3;
    const [nx, ny, nz] = nf(f.n[0], f.n[1], f.n[2]);
    for (const pt of f.v) {
      const [px, py, pz] = xf(pt[0], pt[1], pt[2]);
      prim.positions.push(px, py, pz);
      prim.normals.push(nx, ny, nz);
    }
    prim.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

function addCylinderZ(
  prim: PrimMesh,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  height: number,
  segments = 16,
): void {
  const hz = height / 2;
  const sideBase = prim.positions.length / 3;
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    prim.positions.push(cx + cos * radius, cy + sin * radius, cz - hz);
    prim.normals.push(cos, sin, 0);
    prim.positions.push(cx + cos * radius, cy + sin * radius, cz + hz);
    prim.normals.push(cos, sin, 0);
  }
  for (let i = 0; i < segments; i++) {
    const i0 = sideBase + i * 2;
    prim.indices.push(i0, i0 + 2, i0 + 3, i0, i0 + 3, i0 + 1);
  }
  for (const sign of [1, -1]) {
    const capCenter = prim.positions.length / 3;
    prim.positions.push(cx, cy, cz + sign * hz);
    prim.normals.push(0, 0, sign);
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      prim.positions.push(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius, cz + sign * hz);
      prim.normals.push(0, 0, sign);
    }
    for (let i = 0; i < segments; i++) {
      if (sign > 0) prim.indices.push(capCenter, capCenter + 1 + i, capCenter + 2 + i);
      else prim.indices.push(capCenter, capCenter + 2 + i, capCenter + 1 + i);
    }
  }
}

const MAT = {
  FR4_GREEN: 0,
  GOLD: 1,
  COPPER_MASKED: 2,
  IC_EPOXY: 3,
  SILVER: 4,
  RESISTOR: 5,
  CAPACITOR: 6,
  INDUCTOR: 7,
  CONNECTOR_PLASTIC: 8,
  KEEPOUT: 9,
  DRILL: 10,
  SILKSCREEN: 11,
} as const;

function baseGltfMaterials(): Array<Record<string, unknown>> {
  return [
    {name: 'FR4_SolderMask', pbrMetallicRoughness: {baseColorFactor: [0.05, 0.26, 0.13, 1], metallicFactor: 0.05, roughnessFactor: 0.44}},
    {name: 'ENIG_Gold', pbrMetallicRoughness: {baseColorFactor: [0.92, 0.75, 0.24, 1], metallicFactor: 0.92, roughnessFactor: 0.2}},
    {name: 'Copper_Trace', pbrMetallicRoughness: {baseColorFactor: [0.16, 0.58, 0.3, 1], metallicFactor: 0.45, roughnessFactor: 0.28}},
    {name: 'IC_Epoxy', pbrMetallicRoughness: {baseColorFactor: [0.12, 0.13, 0.15, 1], metallicFactor: 0.05, roughnessFactor: 0.65}},
    {name: 'Silver_Lead', pbrMetallicRoughness: {baseColorFactor: [0.84, 0.86, 0.89, 1], metallicFactor: 0.88, roughnessFactor: 0.22}},
    {name: 'Resistor_Body', pbrMetallicRoughness: {baseColorFactor: [0.15, 0.18, 0.24, 1], metallicFactor: 0.08, roughnessFactor: 0.5}},
    {name: 'Capacitor_MLCC', pbrMetallicRoughness: {baseColorFactor: [0.66, 0.47, 0.28, 1], metallicFactor: 0.05, roughnessFactor: 0.38}},
    {name: 'Inductor_Ferrite', pbrMetallicRoughness: {baseColorFactor: [0.25, 0.31, 0.42, 1], metallicFactor: 0.18, roughnessFactor: 0.46}},
    {name: 'Connector_Plastic', pbrMetallicRoughness: {baseColorFactor: [0.92, 0.9, 0.82, 1], metallicFactor: 0.02, roughnessFactor: 0.48}},
    {name: 'Keepout_Zone', pbrMetallicRoughness: {baseColorFactor: [0.95, 0.26, 0.18, 0.28], metallicFactor: 0.0, roughnessFactor: 0.6}, alphaMode: 'BLEND', doubleSided: true},
    {name: 'Drill_Bore', pbrMetallicRoughness: {baseColorFactor: [0.04, 0.04, 0.05, 1], metallicFactor: 0.0, roughnessFactor: 0.9}},
    {name: 'Silkscreen_White', pbrMetallicRoughness: {baseColorFactor: [0.96, 0.97, 0.98, 1], metallicFactor: 0.0, roughnessFactor: 0.55}},
  ];
}

export async function convertKicadPcbToGlb(
  rawBytes: Buffer,
  fileName: string,
  options?: {occt?: any; pcbPath?: string},
): Promise<{buffer: Buffer; mimeType: string; fileName: string; parsed: ParsedKicadPcb}> {
  const parsed = parseKicadPcb(rawBytes.toString('utf8'));
  const MM = 0.001;
  const centerX = parsed.outline.originX + parsed.outline.width / 2;
  const centerY = parsed.outline.originY + parsed.outline.height / 2;
  const tx = (xMm: number) => (xMm - centerX) * MM;
  const ty = (yMm: number) => -(yMm - centerY) * MM;
  const tBoard = parsed.thicknessMm * MM;

  const materials = baseGltfMaterials();
  const colorMatCache = new Map<string, number>();
  const getStepColorMat = (rgb: [number, number, number]): number => {
    const key = rgb.map(v => Math.round(v * 100)).join(',');
    const existing = colorMatCache.get(key);
    if (existing !== undefined) return existing;
    const isMetallic =
      (rgb[0] > 0.7 && rgb[1] > 0.55 && rgb[2] < 0.4) || // gold/brass
      (rgb[0] > 0.72 && rgb[1] > 0.72 && rgb[2] > 0.72 && Math.abs(rgb[0] - rgb[2]) < 0.08); // silver/tin
    const idx = materials.length;
    materials.push({
      name: `STEP_Mat_${idx}`,
      pbrMetallicRoughness: {
        baseColorFactor: [rgb[0], rgb[1], rgb[2], 1],
        metallicFactor: isMetallic ? 0.85 : 0.08,
        roughnessFactor: isMetallic ? 0.26 : 0.48,
      },
    });
    colorMatCache.set(key, idx);
    return idx;
  };

  const projectRoot = options?.pcbPath ? findProjectRoot(options.pcbPath) : undefined;
  const modelRoots = kicad3dModelRoots(projectRoot);
  const occt = options?.occt ?? null;

  const parts: PartGroup[] = [];

  // 1. PCB FR-4 substrate + white board border silkscreen
  const boardPrim = makePrim(MAT.FR4_GREEN);
  const bw = parsed.outline.width * MM;
  const bh = parsed.outline.height * MM;
  addBox(boardPrim, 0, 0, tBoard / 2, bw, bh, tBoard);

  const silkBorderPrim = makePrim(MAT.SILKSCREEN);
  const inset = 0.6 * MM;
  const sw = 0.18 * MM;
  const sz = tBoard + 0.05 * MM;
  addBox(silkBorderPrim, 0, bh / 2 - inset, sz, bw - inset * 2, sw, 0.04 * MM);
  addBox(silkBorderPrim, 0, -bh / 2 + inset, sz, bw - inset * 2, sw, 0.04 * MM);
  addBox(silkBorderPrim, bw / 2 - inset, 0, sz, sw, bh - inset * 2, 0.04 * MM);
  addBox(silkBorderPrim, -bw / 2 + inset, 0, sz, sw, bh - inset * 2, 0.04 * MM);
  // Board title silkscreen in bottom-left margin
  const boardTitle = fileName.replace(/\.kicad_pcb$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '_');
  addSilkscreenText(
    silkBorderPrim,
    boardTitle,
    -bw / 2 + inset + 12 * MM,
    -bh / 2 + inset + 2.2 * MM,
    sz + 0.01 * MM,
    1.5 * MM,
    0.18 * MM,
  );
  parts.push({name: 'PCB_Substrate', prims: [boardPrim, silkBorderPrim]});

  // 2. Copper Traces (PCB wiring)
  if (parsed.tracks.length > 0) {
    const trackPrim = makePrim(MAT.COPPER_MASKED);
    for (const tr of parsed.tracks) {
      const x1 = tx(tr.x1);
      const y1 = ty(tr.y1);
      const x2 = tx(tr.x2);
      const y2 = ty(tr.y2);
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len < 1e-6) continue;
      const z = tr.layer === 'B.Cu' ? -0.045 * MM : tBoard + 0.045 * MM;
      addBox(
        trackPrim,
        (x1 + x2) / 2,
        (y1 + y2) / 2,
        z,
        len + Math.max(0.2, tr.width) * MM * 0.5,
        Math.max(0.22, tr.width) * MM,
        0.07 * MM,
        Math.atan2(y2 - y1, x2 - x1),
      );
    }
    parts.push({name: 'Copper_Traces', prims: [trackPrim]});
  }

  // 3. Stitched Vias (ENIG gold annular ring + dark micro-drill)
  if (parsed.vias.length > 0) {
    const viaRing = makePrim(MAT.GOLD);
    const viaDrill = makePrim(MAT.DRILL);
    for (const v of parsed.vias) {
      const vx = tx(v.x);
      const vy = ty(v.y);
      addCylinderZ(viaRing, vx, vy, tBoard / 2, (v.size / 2) * MM, tBoard + 0.14 * MM, 14);
      addCylinderZ(viaDrill, vx, vy, tBoard / 2, (v.drill / 2) * MM, tBoard + 0.2 * MM, 12);
    }
    parts.push({name: 'GND_Stitching_Vias', prims: [viaRing, viaDrill]});
  }

  // 4. Components, Solder Pads, Silkscreen Outlines, and Real STEP 3D Models
  for (const fp of parsed.footprints) {
    const cx = tx(fp.x);
    const cy = ty(fp.y);
    const rotRad = (fp.rot * Math.PI) / 180;
    const isBottom = fp.layer === 'B.Cu';
    const zSign = isBottom ? -1 : 1;
    const zBase = isBottom ? 0 : tBoard;
    const fpLow = `${fp.footprint} ${fp.value} ${fp.ref}`.toLowerCase();
    const partPrims: PrimMesh[] = [];

    // Mounting hole
    if (fpLow.includes('mountinghole') || /^h\d+/i.test(fp.ref)) {
      const drillMm = fp.pads[0]?.drill ?? 3.2;
      const ringMm = Math.max(drillMm + 1.8, fp.pads[0]?.sx ?? drillMm + 1.8);
      const ringPrim = makePrim(MAT.GOLD);
      addCylinderZ(ringPrim, cx, cy, tBoard / 2, (ringMm / 2) * MM, tBoard + 0.14 * MM, 24);
      const borePrim = makePrim(MAT.DRILL);
      addCylinderZ(borePrim, cx, cy, tBoard / 2, (drillMm / 2) * MM, tBoard + 0.22 * MM, 24);
      const mhSilk = makePrim(MAT.SILKSCREEN);
      const labelDirY = cy >= 0 ? -1 : 1;
      addSilkscreenText(
        mhSilk,
        fp.ref,
        cx,
        cy + labelDirY * ((ringMm / 2 + 1.4) * MM),
        tBoard + 0.06 * MM,
        1.1 * MM,
        0.15 * MM,
      );
      partPrims.push(ringPrim, borePrim, mhSilk);
      parts.push({name: `${fp.ref}_MountingHole`, prims: partPrims});
      continue;
    }

    // Exposed ENIG gold solder pads + through-hole rings
    const padPrim = makePrim(MAT.GOLD);
    const holePrim = makePrim(MAT.DRILL);
    const cos = Math.cos(rotRad);
    const sin = Math.sin(rotRad);
    for (const pad of fp.pads) {
      const px = cx + (pad.x * cos - -pad.y * sin) * MM;
      const py = cy + (pad.x * sin + -pad.y * cos) * MM;
      if (pad.drill && pad.drill > 0) {
        const outerR = (Math.max(pad.sx, pad.sy, pad.drill + 0.6) / 2) * MM;
        addCylinderZ(padPrim, px, py, tBoard / 2, outerR, tBoard + 0.14 * MM, 16);
        addCylinderZ(holePrim, px, py, tBoard / 2, (pad.drill / 2) * MM, tBoard + 0.2 * MM, 14);
      } else {
        addBox(
          padPrim,
          px,
          py,
          zBase + zSign * 0.05 * MM,
          Math.max(0.85, pad.sx * 1.15) * MM,
          Math.max(0.85, pad.sy * 1.15) * MM,
          0.1 * MM,
          rotRad,
        );
      }
    }
    if (padPrim.positions.length > 0) partPrims.push(padPrim);
    if (holePrim.positions.length > 0) partPrims.push(holePrim);

    // White silkscreen courtyard outline for this footprint
    const silkPrim = makePrim(MAT.SILKSCREEN);
    if (fp.silkLines.length > 0) {
      for (const sl of fp.silkLines) {
        const x1 = cx + (sl.x1 * cos - -sl.y1 * sin) * MM;
        const y1 = cy + (sl.x1 * sin + -sl.y1 * cos) * MM;
        const x2 = cx + (sl.x2 * cos - -sl.y2 * sin) * MM;
        const y2 = cy + (sl.x2 * sin + -sl.y2 * cos) * MM;
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len < 1e-6) continue;
        addBox(
          silkPrim,
          (x1 + x2) / 2,
          (y1 + y2) / 2,
          zBase + zSign * 0.055 * MM,
          len,
          Math.max(0.16, sl.width) * MM,
          0.04 * MM,
          Math.atan2(y2 - y1, x2 - x1),
        );
      }
    } else {
      // Auto silkscreen box around pad extents
      const spanX = Math.max(2.4, ...fp.pads.map(p => Math.abs(p.x) * 2 + p.sx + 0.8)) * MM;
      const spanY = Math.max(1.8, ...fp.pads.map(p => Math.abs(p.y) * 2 + p.sy + 0.8)) * MM;
      const lw = 0.16 * MM;
      const lz = zBase + zSign * 0.055 * MM;
      addBox(silkPrim, cx - (spanY / 2) * sin, cy + (spanY / 2) * cos, lz, spanX, lw, 0.04 * MM, rotRad);
      addBox(silkPrim, cx + (spanY / 2) * sin, cy - (spanY / 2) * cos, lz, spanX, lw, 0.04 * MM, rotRad);
      addBox(silkPrim, cx + (spanX / 2) * cos, cy + (spanX / 2) * sin, lz, lw, spanY, 0.04 * MM, rotRad);
      addBox(silkPrim, cx - (spanX / 2) * cos, cy - (spanX / 2) * sin, lz, lw, spanY, 0.04 * MM, rotRad);
    }
    // Crisp white silkscreen reference designator + component value label
    const isSmaLabel = fpLow.includes('sma') || fpLow.includes('coax');
    const isJstLabel = fpLow.includes('jst') || fpLow.includes('conn') || /^j\d+/i.test(fp.ref);
    const isIcLabel = fpLow.includes('sot') || fpLow.includes('qfn') || fpLow.includes('soic') || /^u\d+/i.test(fp.ref);
    const labelZ = zBase + zSign * 0.065 * MM;
    if (isSmaLabel) {
      // Place ref + label neatly on the inside of the board beside the SMA launch
      const insideX = cx < 0 ? cx + 5.2 * MM : cx - 5.2 * MM;
      addSilkscreenText(silkPrim, fp.ref, insideX, cy + 4.8 * MM, labelZ, 1.35 * MM, 0.17 * MM);
      if (fp.value) {
        addSilkscreenText(silkPrim, fp.value, insideX, cy - 4.8 * MM, labelZ, 0.95 * MM, 0.13 * MM);
      }
    } else if (isJstLabel) {
      const centerOffX = ((Math.max(1, fp.pads.length) - 1) * 1.25) * MM;
      const lx = cx + centerOffX * cos;
      const ly = cy + centerOffX * sin;
      const sideY = ly >= 0 ? -4.8 * MM : 5.0 * MM;
      addSilkscreenText(silkPrim, fp.ref, lx, ly + sideY, labelZ, 1.35 * MM, 0.17 * MM);
      if (fp.value) {
        addSilkscreenText(silkPrim, fp.value, lx, ly + sideY + (sideY > 0 ? 1.7 * MM : -1.7 * MM), labelZ, 0.95 * MM, 0.13 * MM);
      }
    } else if (isIcLabel) {
      addSilkscreenText(silkPrim, fp.ref, cx, cy + 3.6 * MM, labelZ, 1.25 * MM, 0.16 * MM);
      if (fp.value) {
        addSilkscreenText(silkPrim, fp.value, cx, cy - 3.6 * MM, labelZ, 0.95 * MM, 0.13 * MM);
      }
    } else {
      addSilkscreenText(silkPrim, fp.ref, cx, cy + 2.0 * MM, labelZ, 1.05 * MM, 0.14 * MM);
      if (fp.value) {
        addSilkscreenText(silkPrim, fp.value, cx, cy - 2.0 * MM, labelZ, 0.85 * MM, 0.12 * MM);
      }
    }
    if (silkPrim.positions.length > 0) partPrims.push(silkPrim);

    // Try real STEP 3D model from KiCad / standard_parts library first!
    let loadedRealStep = false;
    if (occt) {
      const stepFile = resolveFootprintStepFile(fp, modelRoots);
      if (stepFile) {
        const stepMeshes = loadStepModelMeshes(occt, stepFile);
        if (stepMeshes && stepMeshes.length > 0) {
          loadedRealStep = true;
          for (const sm of stepMeshes) {
            const prim = makePrim(getStepColorMat(sm.color));
            const nVerts = sm.positions.length / 3;
            for (let vi = 0; vi < nVerts; vi++) {
              const lx = sm.positions[vi * 3];
              const ly = sm.positions[vi * 3 + 1];
              const lz = sm.positions[vi * 3 + 2] * zSign;
              prim.positions.push(
                cx + lx * cos - ly * sin,
                cy + lx * sin + ly * cos,
                zBase + lz,
              );
              const nx = sm.normals[vi * 3];
              const ny = sm.normals[vi * 3 + 1];
              const nz = sm.normals[vi * 3 + 2] * zSign;
              prim.normals.push(
                nx * cos - ny * sin,
                nx * sin + ny * cos,
                nz,
              );
            }
            for (let ii = 0; ii < sm.indices.length; ii++) {
              prim.indices.push(sm.indices[ii]);
            }
            partPrims.push(prim);
          }
        }
      }
    }

    // Procedural fallback only if no STEP model was found
    if (!loadedRealStep) {
      if (fpLow.includes('sma') || fpLow.includes('coax')) {
        const goldPrim = makePrim(MAT.GOLD);
        addBox(goldPrim, cx, cy, zBase + zSign * 3.2 * MM, 6.4 * MM, 6.4 * MM, 6.4 * MM, rotRad);
        addBox(goldPrim, cx - cos * 6.5 * MM, cy - sin * 6.5 * MM, zBase + zSign * 3.2 * MM, 7.0 * MM, 5.2 * MM, 5.2 * MM, rotRad);
        partPrims.push(goldPrim);
      } else if (fpLow.includes('jst') || fpLow.includes('conn') || /^j\d+/i.test(fp.ref)) {
        const nPins = Math.max(2, fp.pads.length);
        const bodyW = Math.max(5.0, nPins * 2.5 + 2.4) * MM;
        const plasticPrim = makePrim(MAT.CONNECTOR_PLASTIC);
        addBox(plasticPrim, cx, cy, zBase + zSign * 3.5 * MM, bodyW, 5.8 * MM, 7.0 * MM, rotRad);
        partPrims.push(plasticPrim);
      } else if (fpLow.includes('sot') || fpLow.includes('qfn') || fpLow.includes('soic') || /^u\d+/i.test(fp.ref)) {
        const icPrim = makePrim(MAT.IC_EPOXY);
        addBox(icPrim, cx, cy, zBase + zSign * 0.85 * MM, 4.6 * MM, 2.6 * MM, 1.5 * MM, rotRad);
        partPrims.push(icPrim);
      } else {
        const isCap = /^c\d+/i.test(fp.ref) || fpLow.includes('cap');
        const isInd = /^l\d+/i.test(fp.ref) || fpLow.includes('ind');
        const bodyPrim = makePrim(isCap ? MAT.CAPACITOR : isInd ? MAT.INDUCTOR : MAT.RESISTOR);
        const capPrim = makePrim(MAT.SILVER);
        const hgt = (isInd ? 1.0 : isCap ? 0.85 : 0.55) * MM;
        addBox(bodyPrim, cx, cy, zBase + zSign * (hgt / 2 + 0.06 * MM), 1.2 * MM, 1.0 * MM, hgt, rotRad);
        for (const s of [-1, 1]) {
          addBox(capPrim, cx + s * 0.75 * MM * cos, cy + s * 0.75 * MM * sin, zBase + zSign * (hgt / 2 + 0.06 * MM), 0.42 * MM, 1.02 * MM, hgt * 1.02, rotRad);
        }
        partPrims.push(bodyPrim, capPrim);
      }
    }

    const label = fp.value ? `${fp.ref}_${fp.value}` : fp.ref;
    parts.push({name: label.replace(/[^a-zA-Z0-9._-]+/g, '_'), prims: partPrims});
  }

  // 5. Keep-out zones
  for (const ko of parsed.keepouts) {
    const kxs = ko.points.map(p => p[0]);
    const kys = ko.points.map(p => p[1]);
    const minX = Math.min(...kxs);
    const maxX = Math.max(...kxs);
    const minY = Math.min(...kys);
    const maxY = Math.max(...kys);
    const koPrim = makePrim(MAT.KEEPOUT);
    addBox(
      koPrim,
      tx((minX + maxX) / 2),
      ty((minY + maxY) / 2),
      tBoard + 0.14 * MM,
      Math.max(0.5, maxX - minX) * MM,
      Math.max(0.5, maxY - minY) * MM,
      0.16 * MM,
    );
    parts.push({name: `Keepout_${ko.name}`, prims: [koPrim]});
  }

  // Pack PartGroups into binary GLB
  const binChunks: Buffer[] = [];
  let binOffset = 0;
  const bufferViews: Array<Record<string, unknown>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const gltfMeshes: Array<Record<string, unknown>> = [];
  const gltfNodes: Array<Record<string, unknown>> = [];

  const appendBuf = (buf: Buffer, target: number): number => {
    const pad = (4 - (binOffset % 4)) % 4;
    if (pad) {
      binChunks.push(Buffer.alloc(pad));
      binOffset += pad;
    }
    const idx = bufferViews.length;
    bufferViews.push({buffer: 0, byteOffset: binOffset, byteLength: buf.length, target});
    binChunks.push(buf);
    binOffset += buf.length;
    return idx;
  };

  for (const part of parts) {
    const gltfPrims: Array<Record<string, unknown>> = [];
    for (const prim of part.prims) {
      if (prim.positions.length === 0 || prim.indices.length === 0) continue;
      const posArr = new Float32Array(prim.positions);
      const normArr = new Float32Array(prim.normals);
      const idxArr = new Uint32Array(prim.indices);

      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < posArr.length; i += 3) {
        if (posArr[i] < minX) minX = posArr[i];
        if (posArr[i + 1] < minY) minY = posArr[i + 1];
        if (posArr[i + 2] < minZ) minZ = posArr[i + 2];
        if (posArr[i] > maxX) maxX = posArr[i];
        if (posArr[i + 1] > maxY) maxY = posArr[i + 1];
        if (posArr[i + 2] > maxZ) maxZ = posArr[i + 2];
      }

      const posBv = appendBuf(Buffer.from(posArr.buffer), 34962);
      const normBv = appendBuf(Buffer.from(normArr.buffer), 34962);
      const idxBv = appendBuf(Buffer.from(idxArr.buffer), 34963);

      const posAcc = accessors.length;
      accessors.push({
        bufferView: posBv,
        componentType: 5126,
        count: posArr.length / 3,
        type: 'VEC3',
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      });
      const normAcc = accessors.length;
      accessors.push({
        bufferView: normBv,
        componentType: 5126,
        count: normArr.length / 3,
        type: 'VEC3',
      });
      const idxAcc = accessors.length;
      accessors.push({
        bufferView: idxBv,
        componentType: 5125,
        count: idxArr.length,
        type: 'SCALAR',
      });
      gltfPrims.push({
        attributes: {POSITION: posAcc, NORMAL: normAcc},
        indices: idxAcc,
        material: prim.materialIndex,
      });
    }
    if (!gltfPrims.length) continue;
    const meshIdx = gltfMeshes.length;
    gltfMeshes.push({name: part.name, primitives: gltfPrims});
    gltfNodes.push({name: part.name, mesh: meshIdx});
  }

  const binBuf = Buffer.concat(binChunks);
  const gltfJson = {
    asset: {version: '2.0', generator: '3d-build-kicad-glb'},
    scene: 0,
    scenes: [{nodes: gltfNodes.map((_, i) => i)}],
    nodes: gltfNodes,
    meshes: gltfMeshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{byteLength: binBuf.length}],
  };

  const jsonBuf = Buffer.from(JSON.stringify(gltfJson), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  const binPad = (4 - (binBuf.length % 4)) % 4;
  const jsonChunkLen = jsonBuf.length + jsonPad;
  const binChunkLen = binBuf.length + binPad;
  const totalLen = 12 + 8 + jsonChunkLen + 8 + binChunkLen;

  const glb = Buffer.alloc(totalLen);
  glb.writeUInt32LE(0x46546c67, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(totalLen, 8);
  let off = 12;
  glb.writeUInt32LE(jsonChunkLen, off);
  glb.writeUInt32LE(0x4e4f534a, off + 4);
  off += 8;
  jsonBuf.copy(glb, off);
  off += jsonBuf.length;
  for (let i = 0; i < jsonPad; i++) glb[off++] = 0x20;
  glb.writeUInt32LE(binChunkLen, off);
  glb.writeUInt32LE(0x004e4942, off + 4);
  off += 8;
  binBuf.copy(glb, off);
  off += binBuf.length;
  for (let i = 0; i < binPad; i++) glb[off++] = 0x00;

  return {
    buffer: glb,
    mimeType: 'model/gltf-binary',
    fileName: fileName.replace(/\.kicad_pcb$/i, '.glb'),
    parsed,
  };
}

// ---------------------------------------------------------------------------
// Companion electronics artifact collector (runs/, .kicad_dru, wiring, RF, SPICE)
// ---------------------------------------------------------------------------

export function findProjectRoot(startPath: string): string {
  let cur = fs.statSync(startPath).isDirectory() ? startPath : path.dirname(startPath);
  for (let depth = 0; depth < 6; depth++) {
    if (
      fs.existsSync(path.join(cur, 'spine.yaml')) ||
      fs.existsSync(path.join(cur, '.engbench', 'project.db')) ||
      fs.existsSync(path.join(cur, 'runs')) ||
      fs.existsSync(path.join(cur, 'electronics', 'harness.yaml'))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return fs.statSync(startPath).isDirectory() ? startPath : path.dirname(startPath);
}

function readJsonSafe(filePath: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

const schematicSvgCache = new Map<string, {mtimeMs: number; svg: string}>();

function findProjectKicadFile(projectRoot: string, ext: '.kicad_pcb' | '.kicad_sch', preferredPath?: string): string | null {
  if (preferredPath && preferredPath.toLowerCase().endsWith(ext) && fs.existsSync(preferredPath)) {
    return preferredPath;
  }
  const searchDirs = [path.join(projectRoot, 'electronics'), projectRoot];
  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir, {withFileTypes: true});
      const hit = entries.find(e => e.isFile() && e.name.toLowerCase().endsWith(ext));
      if (hit) return path.join(dir, hit.name);
    } catch {
      // ignore
    }
  }
  return null;
}

function escXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderPcb2dSvg(parsed: ParsedKicadPcb): string {
  const {originX: minX, originY: minY, width, height} = parsed.outline;
  const pad = Math.max(4, Math.min(10, Math.max(width, height) * 0.06));
  const vx = minX - pad;
  const vy = minY - pad;
  const vw = width + pad * 2;
  const vh = height + pad * 2;
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx.toFixed(2)} ${vy.toFixed(2)} ${vw.toFixed(2)} ${vh.toFixed(2)}" width="100%" height="100%" style="background:#0e1116">`);
  out.push(`<defs><pattern id="pcbGrid" width="5" height="5" patternUnits="userSpaceOnUse"><path d="M 5 0 L 0 0 0 5" fill="none" stroke="rgba(255,255,255,0.05)" stroke-width="0.12"/></pattern></defs>`);
  out.push(`<rect x="${vx.toFixed(2)}" y="${vy.toFixed(2)}" width="${vw.toFixed(2)}" height="${vh.toFixed(2)}" fill="url(#pcbGrid)"/>`);
  out.push(`<rect x="${minX.toFixed(2)}" y="${minY.toFixed(2)}" width="${width.toFixed(2)}" height="${height.toFixed(2)}" rx="1.2" fill="#0e3b24" stroke="#facc15" stroke-width="0.35"/>`);
  for (const ko of parsed.keepouts) {
    if (ko.points.length < 3) continue;
    const pts = ko.points.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
    out.push(`<polygon points="${pts}" fill="rgba(245,158,11,0.10)" stroke="#f59e0b" stroke-width="0.25" stroke-dasharray="1.2 0.8"/>`);
  }
  for (const tr of parsed.tracks) {
    if (tr.layer === 'F.Cu') continue;
    out.push(`<line x1="${tr.x1.toFixed(2)}" y1="${tr.y1.toFixed(2)}" x2="${tr.x2.toFixed(2)}" y2="${tr.y2.toFixed(2)}" stroke="#38bdf8" stroke-width="${Math.max(0.22, tr.width).toFixed(2)}" stroke-linecap="round" opacity="0.88"/>`);
  }
  for (const tr of parsed.tracks) {
    if (tr.layer !== 'F.Cu') continue;
    out.push(`<line x1="${tr.x1.toFixed(2)}" y1="${tr.y1.toFixed(2)}" x2="${tr.x2.toFixed(2)}" y2="${tr.y2.toFixed(2)}" stroke="#f87171" stroke-width="${Math.max(0.22, tr.width).toFixed(2)}" stroke-linecap="round" opacity="0.92"/>`);
  }
  for (const v of parsed.vias) {
    out.push(`<circle cx="${v.x.toFixed(2)}" cy="${v.y.toFixed(2)}" r="${(v.size / 2).toFixed(2)}" fill="#eab308"/><circle cx="${v.x.toFixed(2)}" cy="${v.y.toFixed(2)}" r="${(v.drill / 2).toFixed(2)}" fill="#0e1116"/>`);
  }
  const footprints = [];
  for (const fp of parsed.footprints) {
    const rad = (-fp.rot * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rotPt = (lx: number, ly: number): [number, number] => [
      fp.x + lx * cos - ly * sin,
      fp.y + lx * sin + ly * cos,
    ];
    out.push(`<g data-ref="${escXml(fp.ref)}" style="cursor:pointer">`);
    out.push(`<title>${escXml([fp.ref, fp.value].filter(Boolean).join(' · '))}</title>`);
    let bMinX = fp.x - 1.2;
    let bMaxX = fp.x + 1.2;
    let bMinY = fp.y - 1.0;
    let bMaxY = fp.y + 1.0;
    for (const p of fp.pads) {
      const [px, py] = rotPt(p.x, p.y);
      const isLargePatch = p.sx >= 10 || p.sy >= 10;
      const w = Math.abs(p.sx * cos) + Math.abs(p.sy * sin);
      const h = Math.abs(p.sx * sin) + Math.abs(p.sy * cos);
      bMinX = Math.min(bMinX, px - w / 2);
      bMaxX = Math.max(bMaxX, px + w / 2);
      bMinY = Math.min(bMinY, py - h / 2);
      bMaxY = Math.max(bMaxY, py + h / 2);
      if (p.drill && p.drill > 0) {
        out.push(`<circle cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" r="${(Math.max(p.sx, p.sy) / 2).toFixed(2)}" fill="#eab308" stroke="#fef08a" stroke-width="0.08"/>`);
        out.push(`<circle cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" r="${(p.drill / 2).toFixed(2)}" fill="#0e1116"/>`);
      } else {
        const fill = isLargePatch ? 'rgba(234,179,8,0.85)' : '#f59e0b';
        out.push(`<rect x="${(px - w / 2).toFixed(2)}" y="${(py - h / 2).toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx="0.15" fill="${fill}" stroke="#fde68a" stroke-width="0.1"/>`);
      }
    }
    out.push(`<rect x="${(bMinX - 0.35).toFixed(2)}" y="${(bMinY - 0.35).toFixed(2)}" width="${(bMaxX - bMinX + 0.7).toFixed(2)}" height="${(bMaxY - bMinY + 0.7).toFixed(2)}" rx="0.25" fill="none" stroke="rgba(241,245,249,0.55)" stroke-width="0.16"/>`);
    footprints.push({fp, left: bMinX - 0.5, right: bMaxX + 0.5, top: bMinY - 0.5, bottom: bMaxY + 0.5});
    out.push('</g>');
  }
  // Reserve all pad boxes first so later footprints can't cover earlier labels.
  type Box = {left: number; right: number; top: number; bottom: number};
  const occupied: Box[] = [...footprints];
  const size = Math.max(1.3, Math.min(2.1, width * 0.016));
  for (const {fp, left, right, top, bottom} of footprints) {
    const w = size * (fp.ref.length * 0.66 + 0.5);
    const h = size * 1.45;
    const candidates = [
      [fp.x, top - h / 2], [fp.x, bottom + h / 2],
      [right + w / 2, fp.y], [left - w / 2, fp.y],
      [left + w / 2, top - h / 2], [right - w / 2, top - h / 2],
      [left + w / 2, bottom + h / 2], [right - w / 2, bottom + h / 2],
    ];
    for (const [x, y] of candidates) {
      const box = {left: x - w / 2, right: x + w / 2, top: y - h / 2, bottom: y + h / 2};
      if (box.left < minX || box.right > minX + width || box.top < minY || box.bottom > minY + height) continue;
      if (occupied.some(b => box.left < b.right && box.right > b.left && box.top < b.bottom && box.bottom > b.top)) continue;
      occupied.push(box);
      out.push(`<text data-ref="${escXml(fp.ref)}" x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central" fill="#f8fafc" stroke="#0e1116" stroke-width="0.4" paint-order="stroke" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="${size}" font-weight="600" style="cursor:pointer"><title>${escXml(fp.value || fp.ref)}</title>${escXml(fp.ref)}</text>`);
      break;
    }
  }
  const ly = minY + height + pad * 0.6;
  out.push(`<g font-family="ui-sans-serif,system-ui,sans-serif" font-size="2.0" fill="#cbd5e1">`);
  out.push(`<rect x="${minX.toFixed(2)}" y="${(ly - 1.5).toFixed(2)}" width="2.4" height="1.2" fill="#f87171"/><text x="${(minX + 3.2).toFixed(2)}" y="${ly.toFixed(2)}">F.Cu</text>`);
  out.push(`<rect x="${(minX + 12).toFixed(2)}" y="${(ly - 1.5).toFixed(2)}" width="2.4" height="1.2" fill="#38bdf8"/><text x="${(minX + 15.2).toFixed(2)}" y="${ly.toFixed(2)}">B.Cu</text>`);
  out.push(`<rect x="${(minX + 24).toFixed(2)}" y="${(ly - 1.5).toFixed(2)}" width="2.4" height="1.2" fill="#eab308"/><text x="${(minX + 27.2).toFixed(2)}" y="${ly.toFixed(2)}">Pads / Patch / Vias</text>`);
  out.push(`<rect x="${(minX + 54).toFixed(2)}" y="${(ly - 1.5).toFixed(2)}" width="2.4" height="1.2" fill="none" stroke="#facc15" stroke-width="0.3"/><text x="${(minX + 57.2).toFixed(2)}" y="${ly.toFixed(2)}">${width.toFixed(0)} × ${height.toFixed(0)} mm (${parsed.copperLayers.length}L)</text>`);
  out.push('</g></svg>');
  return out.join('');
}

function exportSchematicSvg(schPath: string): string | undefined {
  try {
    const st = fs.statSync(schPath);
    const cached = schematicSvgCache.get(schPath);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.svg;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'werk-sch-svg-'));
    try {
      execFileSync('kicad-cli', ['sch', 'export', 'svg', '-o', tmpDir, schPath], {
        timeout: 12000,
        stdio: 'ignore',
      });
      const svgFiles = fs.readdirSync(tmpDir).filter(f => f.toLowerCase().endsWith('.svg'));
      if (svgFiles.length > 0) {
        const svg = fs.readFileSync(path.join(tmpDir, svgFiles[0]), 'utf8');
        schematicSvgCache.set(schPath, {mtimeMs: st.mtimeMs, svg});
        return svg;
      }
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  } catch {
    // kicad-cli unavailable or export failed
  }
  return undefined;
}

export function collectElectronicsSummary(
  modelPath: string,
  parsedPcb?: ParsedKicadPcb,
  projectRoot = findProjectRoot(modelPath),
): ElectronicsSummary | null {
  const summary: ElectronicsSummary = {projectRoot};

  const pcbFilePath = findProjectKicadFile(projectRoot, '.kicad_pcb', modelPath);
  const schFilePath = findProjectKicadFile(projectRoot, '.kicad_sch', modelPath.replace(/\.kicad_pcb$/i, '.kicad_sch'));

  let effectivePcb = parsedPcb;
  if (!effectivePcb && pcbFilePath) {
    try {
      effectivePcb = parseKicadPcb(fs.readFileSync(pcbFilePath, 'utf8'));
    } catch {
      // ignore parse errors
    }
  }

  if (effectivePcb && pcbFilePath) {
    const druPath = pcbFilePath.replace(/\.kicad_pcb$/i, '.kicad_dru');
    let druRules: string[] | undefined;
    if (fs.existsSync(druPath)) {
      const druText = fs.readFileSync(druPath, 'utf8');
      druRules = [...druText.matchAll(/\(rule\s+"([^"]+)"/g)].map(m => m[1]);
    }
    summary.pcb = {
      fileName: path.basename(pcbFilePath),
      thicknessMm: effectivePcb.thicknessMm,
      copperLayers: effectivePcb.copperLayers,
      outlineMm: effectivePcb.outline,
      footprints: effectivePcb.footprints.map(fp => ({
        ref: fp.ref,
        value: fp.value,
        footprint: fp.footprint,
        layer: fp.layer,
        x: Math.round(fp.x * 100) / 100,
        y: Math.round(fp.y * 100) / 100,
        rot: fp.rot,
        padCount: fp.pads.length,
      })),
      nets: effectivePcb.nets.map(n => n.name),
      keepoutCount: effectivePcb.keepouts.length,
      ...(druRules && druRules.length ? {druRules} : {}),
    };
  }

  const pcbSvg = effectivePcb ? renderPcb2dSvg(effectivePcb) : undefined;
  const schematicSvg = schFilePath ? exportSchematicSvg(schFilePath) : undefined;
  if (pcbSvg || schematicSvg) {
    summary.circuit = {
      ...(pcbSvg ? {pcbSvg} : {}),
      ...(schematicSvg ? {schematicSvg} : {}),
      ...(pcbFilePath ? {pcbFile: path.basename(pcbFilePath)} : {}),
      ...(schFilePath ? {schematicFile: path.basename(schFilePath)} : {}),
    };
  }

  const runsDir = path.join(projectRoot, 'runs');
  if (fs.existsSync(runsDir) && fs.statSync(runsDir).isDirectory()) {
    // Keep the historical run log intact, but do not mix superseded hardware
    // into this revision's circuit, link budget or field overlays.
    const selection = readJsonSafe(path.join(projectRoot, 'electronics', 'study-selection.json'));
    const retired = new Set(Array.isArray(selection?.superseded) ? selection.superseded : []);
    const runDirs = fs
      .readdirSync(runsDir)
      .filter(id => !retired.has(id))
      .sort()
      .reverse()
      .map(d => path.join(runsDir, d))
      .filter(d => {
        try {
          return fs.statSync(d).isDirectory();
        } catch {
          return false;
        }
      });

    // Standalone harness checks can be retained outside adapter-managed runs.
    const harnessId = selection?.harnessEvidence;
    if (typeof harnessId === 'string' && /^[a-zA-Z0-9_-]+$/.test(harnessId)) {
      runDirs.push(path.join(projectRoot, 'evidence', harnessId));
    }
    for (const rdir of runDirs) {
      if (!summary.diagnostics) {
        const kicadRep = readJsonSafe(path.join(rdir, 'kicad-report.json'));
        if (kicadRep) {
          const erc = kicadRep.results?.erc || {};
          const drc = kicadRep.results?.drc || {};
          summary.diagnostics = {
            source: 'pcb_design (kicad-cli)',
            ercErrors: Number(erc.erc_errors ?? 0),
            ercWarnings: Number(erc.erc_warnings ?? 0),
            drcErrors: Number(drc.drc_errors ?? 0),
            drcWarnings: Number(drc.drc_warnings ?? 0),
            unconnected: Number(drc.unconnected_items ?? 0),
            total: Number(kicadRep.diagnostics_total ?? 0),
            byType: kicadRep.diagnostics_by_type || {},
            items: Array.isArray(kicadRep.diagnostics) ? kicadRep.diagnostics : [],
          };
        }
      }

      if (!summary.wiring) {
        const hRep = readJsonSafe(path.join(rdir, 'harness-report.json'));
        if (hRep && Array.isArray(hRep.wires)) {
          const svgPath = path.join(rdir, 'harness.svg');
          const svg = fs.existsSync(svgPath) ? fs.readFileSync(svgPath, 'utf8') : undefined;
          const wires = hRep.wires;
          summary.wiring = {
            ...(hRep.physical && typeof hRep.physical === 'object' ? {physical: hRep.physical} : {}),
            wireCount: wires.length,
            connectorCount: Object.keys(hRep.connectors || {}).length,
            errors: Math.max(
              wires.filter((w: any) => w.status === 'fail').length,
              Array.isArray(hRep.diagnostics) ? hRep.diagnostics.filter((d: any) => d?.severity === 'error').length : 0,
            ),
            maxVoltageDropPct: Math.max(
              0,
              ...wires.map((w: any) => Number(w.voltage_drop_pct || 0)),
            ),
            svg,
            wires,
            diagnostics: Array.isArray(hRep.diagnostics) ? hRep.diagnostics : [],
          };
        }
      }

      {
        const sRep = readJsonSafe(path.join(rdir, 'spice-report.json'));
        if (sRep) {
          if (!summary.spice) {
            summary.spice = {measurements: {}, operatingPoint: {}};
          }
          const meas = sRep.measurements || {};
          if (Object.keys(summary.spice.measurements).length === 0 && Object.keys(meas).length > 0) {
            summary.spice.measurements = meas;
          }
          let op: Record<string, number> = {...(sRep.operating_point || {})};
          if (Object.keys(op).length === 0) {
            const stdoutPath = path.join(rdir, 'spice.stdout.log');
            if (fs.existsSync(stdoutPath)) {
              try {
                const txt = fs.readFileSync(stdoutPath, 'utf8');
                let inTable = false;
                for (const line of txt.split(/\r?\n/)) {
                  if (/^\s*(Node\s+Voltage|Source\s+Current)\s*$/i.test(line)) {
                    inTable = true;
                    continue;
                  }
                  if (inTable && /^\s*Diode models|^\s*$/i.test(line) && Object.keys(op).length > 0) {
                    if (/^\s*Diode models/i.test(line)) inTable = false;
                    continue;
                  }
                  if (inTable) {
                    const m = line.match(/^\s*([a-zA-Z0-9_#.:-]+)\s+([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*$/);
                    if (m) {
                      const k = m[1].toLowerCase();
                      const v = Number(m[2]);
                      if (Number.isFinite(v) && !k.startsWith('be_') && !k.endsWith('_int1') && k !== 'ldo_int') {
                        op[k] = v;
                      }
                    }
                  }
                }
              } catch {
                // ignore parse errors
              }
            }
          }
          if (Object.keys(summary.spice.operatingPoint).length === 0 && Object.keys(op).length > 0) {
            summary.spice.operatingPoint = op;
          }
        }
      }

      if (!summary.traveler) {
        const tRep = readJsonSafe(path.join(rdir, 'traveler.json'));
        if (tRep && Array.isArray(tRep.steps) && tRep.steps.length > 0) {
          summary.traveler = {
            travelerId: String(tRep.traveler_id || path.basename(rdir)),
            steps: tRep.steps,
          };
        }
      }

      if (!summary.farfield) {
        const oemSum = readJsonSafe(path.join(rdir, 'stage', 'openems-summary.json'));
        if (oemSum?.farfield_3d && Array.isArray(oemSum.farfield_3d.gain_dbi) && Array.isArray(oemSum.farfield_3d.theta_deg)) {
          summary.farfield = oemSum.farfield_3d;
        }
      }
      const runJson = readJsonSafe(path.join(rdir, 'run.json'));
      if (runJson?.adapter === 'rf_network' && !summary.rf && runJson.metrics) {
        summary.rf = runJson.metrics;
      }
      if (runJson?.adapter === 'antenna_analysis' && !summary.antenna && runJson.metrics) {
        summary.antenna = runJson.metrics;
      }
    }
  }

  const hasAny = Boolean(
    summary.pcb ||
      summary.circuit ||
      summary.diagnostics ||
      summary.wiring ||
      summary.rf ||
      summary.farfield ||
      summary.spice ||
      summary.antenna ||
      summary.traveler,
  );
  return hasAny ? summary : null;
}
