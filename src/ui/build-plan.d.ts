export type Vec = [number, number, number];
export type ModelPart = {id: string; label?: string; material?: string; center: Vec; size: Vec};
export type BuildPart = ModelPart & {
  label: string; process: string; material?: string; quantity: number; notes?: string;
  category: 'electronics' | 'hardware' | 'fabricated' | 'printable' | 'purchased' | 'unclassified';
  group: string;
  trayOffset: Vec;
};
export type BuildTrack = {
  id: string; offsets: Vec[]; axis: Vec; degrees: number; start: number; end: number;
  highlight: boolean; tool?: 'driver' | 'glue' | 'nozzle' | 'cutter' | 'probe';
  toolPath?: Vec[];
  print?: {bed: number; layers: number; color: number};
};
export type BuildStep = {
  section: string; title: string; instruction: string; warning?: string; tools: string[];
  duration: number; visible: string[]; tracks: BuildTrack[]; focus: string[];
};
export type Workshop = {
  printer: string;
  equipment: string[];
  drawers: {name:string; items:{name:string; eta?:string}[]}[];
};
export type BuildPlan = {
  workshop?: Workshop;
  generated: boolean; tools: string[]; parts: BuildPart[]; steps: BuildStep[]; shopping: string; bom: string;
};
