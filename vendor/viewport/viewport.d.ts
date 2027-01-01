export interface ViewportBounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface ViewportCameraPose {
  position: [number, number, number];
  target: [number, number, number];
  up?: [number, number, number];
}

export interface ViewportSectionPlane {
  normal: [number, number, number];
  offset: number;
}

export interface ViewportPart {
  id: string;
  name?: string;
  bounds?: ViewportBounds;
  color?: string;
  finish?: string;
  [key: string]: unknown;
}

export interface CadViewportCallbacks {
  beforeRender?: () => void;
  pickOverlay?: (ray: import('three').Ray, distance: number) => boolean;
  onSelect?: (id: string | null) => void;
  onHover?: (id: string | null) => void;
  onSelectPart?: (id: string | null) => void;
  onHoverPart?: (id: string | null) => void;
  onCameraChange?: (pose: ViewportCameraPose) => void;
  [key: string]: unknown;
}

export class CadViewport {
  container: HTMLElement;
  bounds: ViewportBounds;
  parts: Map<string, ViewportPart>;
  hiddenParts: Set<string>;
  style: {translucent: boolean; partTints: boolean; edges: boolean; grid: boolean};
  explodeAmount: number;
  sectionPlane: ViewportSectionPlane | null;
  selectedPartId: string | null;
  hoveredPartId: string | null;
  constructor(container: HTMLElement, callbacks?: CadViewportCallbacks);
  loadGltf(source: string | ArrayBuffer | Uint8Array, parts?: ViewportPart[], catalog?: Record<string, {label: string}>, finishes?: Record<string, string>): Promise<ViewportPart[]>;
  setTheme(theme: 'light' | 'dark'): void;
  setStyle(patch: Partial<{translucent: boolean; partTints: boolean; edges: boolean; grid: boolean}>): void;
  setExplode(amount: number): void;
  setAxisSection(share: number | null, config?: {axis: 0 | 1 | 2; flip: boolean}): string[];
  setSectionPlane(plane: ViewportSectionPlane | null): string[];
  setPartVisibility(partId: string, visible: boolean): void;
  setSelectedPart(partId: string | null): void;
  showAllParts(): void;
  isolatePart(partId: string | null): void;
  selectPart(partId: string | null): void;
  focusPart(partId: string): void;
  fitToView(): void;
  turnTo(direction: [number, number, number]): void;
  getCameraQuaternion(): [number, number, number, number];
  setCameraDirection(dir: [number, number, number], up?: [number, number, number]): void;
  setCameraPose(pose: ViewportCameraPose): void;
  getCameraPose(): ViewportCameraPose;
  getParts(): ViewportPart[];
  getBounds(): ViewportBounds;
  applyPartMaterials(overrides: Array<{id: string; material?: string; color?: string}>): void;
  exportPartStl?(partId: string): ArrayBuffer | null;
  duplicatePart?(partId: string): ViewportPart | null;
  deletePart?(partId: string): boolean;
  pickPartAtEvent?(ev: MouseEvent | PointerEvent): string | null;
  setInset(inset: Record<string, number>): void;
  resize(): void;
  dispose(): void;
  [key: string]: any;
}
