import {createViewCube, type ViewCubeHandle} from './viewcube.ts';
import type {CadViewport, ViewportCameraPose, ViewportPart} from '../../vendor/viewport/viewport.js';

type ViewBarTool = 'views' | 'explode' | 'section' | 'display' | 'parts' | 'hidden' | null;

export interface ViewBarPart extends ViewportPart {
  label?: string;
  material?: string;
  sizeMm?: [number, number, number];
}

export interface ViewBarPartsData {
  native?: boolean;
  parts: ViewBarPart[];
  spine?: {
    parts?: Record<string, any>;
  };
  selectedPartId?: string | null;
  hiddenParts: Set<string>;
  suppressedParts?: Set<string>;
}

export interface CreateViewBarOptions {
  viewport: CadViewport;
  container: HTMLElement;
  keptCubeEl: HTMLElement;
  dragOverlayEl: HTMLElement;
  settingsBackdropEl: HTMLElement;
  initialPrefs?: Record<string, any>;
  onSavePrefs?: (prefs: Record<string, unknown>) => void;
  onUnitsChange?: (units: string) => void;
  getPartsData?: () => ViewBarPartsData;
  onSelectPart?: (partId: string | null) => void;
  partCommentAction?: (id: string, point?: number[]) => (() => void) | undefined;
  onFocusPart?: (partId: string) => void;
  onTogglePartVisibility?: (partId: string) => void;
  onIsolatePart?: (partId: string) => void;
  onShowAllParts?: () => void;
  onExportPart?: (partId: string) => void;
  onRenamePart?: (partId: string, nextName: string) => void;
  onDuplicatePart?: (partId: string) => void;
  onSuppressPart?: (partId: string) => void;
  onDeletePart?: (partId: string) => void;
}

const MM_PER_IN = 25.4;

const ICONS = {
  chevronDown: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`,
  chevronRight: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`,
  views: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>`,
  explodeOff: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/></svg>`,
  explodeOn: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m12 2 7 3.5-7 3.5-7-3.5L12 2Z"/><path d="M5 10.5v5l5.5 3v-5L5 10.5Z"/><path d="M19 10.5v5l-5.5 3v-5L19 10.5Z"/></svg>`,
  section: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4.5 7.3v9.4L12 21l7.5-4.3V7.3L12 3Z"/><path d="M14.5 2 9.5 22"/></svg>`,
  displaySolid: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M15.5 6.5a6.5 6.5 0 0 1 0 11" opacity="0.45"/></svg>`,
  displayXray: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.2 12c2.5 2.4 15.1 2.4 17.6 0"/><path d="M3.2 12c2.5-2.4 15.1-2.4 17.6 0" stroke-dasharray="2.5 2.5"/></svg>`,
  plus: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
  close: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>`,
  focus: `<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="9" cy="9" r="3"/><path d="M9 2.5v2M9 13.5v2M2.5 9h2M13.5 9h2"/></svg>`,
  isolate: `<svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6V3.5A.5.5 0 0 1 3.5 3H6M12 3h2.5a.5.5 0 0 1 .5.5V6M15 12v2.5a.5.5 0 0 1-.5.5H12M6 15H3.5a.5.5 0 0 1-.5-.5V12"/><circle cx="9" cy="9" r="2"/></svg>`,
  gear: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>`,
  eye: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
  eyeOff: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`,
};

function formatPartLabel(part: ViewBarPart): string {
  return part.label || (part.name || part.id || 'Part').replace(/_/g, ' ');
}

function formatPartDims(part: ViewBarPart, units: string): string {
  const b = part.bounds;
  if (!b) return '—';
  const dx = Math.abs(b.max[0] - b.min[0]);
  const dy = Math.abs(b.max[1] - b.min[1]);
  const dz = Math.abs(b.max[2] - b.min[2]);
  const scaleMm = Math.max(dx, dy, dz) < 5 ? 1000 : 1;
  if (units === 'imperial') {
    return `${((dx * scaleMm) / MM_PER_IN).toFixed(2)} × ${((dy * scaleMm) / MM_PER_IN).toFixed(2)} × ${((dz * scaleMm) / MM_PER_IN).toFixed(2)} in`;
  }
  return `${(dx * scaleMm).toFixed(1)} × ${(dy * scaleMm).toFixed(1)} × ${(dz * scaleMm).toFixed(1)} mm`;
}

function directionLabel(pose: ViewportCameraPose | null | undefined): string {
  // The bundled viewport serializes its camera position under "eye".
  const position = (pose as {eye?: number[]} | undefined)?.eye ?? pose?.position;
  if (!position || !pose?.target) return 'Corner';
  const dx = position[0] - pose.target[0];
  const dy = position[1] - pose.target[1];
  const dz = position[2] - pose.target[2];
  const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz);
  const max = Math.max(ax, ay, az) || 1;
  const majors = [ax > max * 0.45, ay > max * 0.45, az > max * 0.45].filter(Boolean).length;
  if (majors >= 3) return 'Corner';
  if (majors === 2) return 'Edge';
  if (az === max) return dz > 0 ? 'Top' : 'Bottom';
  if (ax === max) return dx > 0 ? 'Front' : 'Back';
  return dy > 0 ? 'Left' : 'Right';
}

function buildWireCubeSvg(size = 42, scale = 1) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" fill="none" stroke="rgba(255,255,255,0.42)" stroke-width="1.35" style="transform:scale(${scale})">
    <polygon points="24,6 40,14 24,22 8,14"/>
    <polygon points="8,14 24,22 24,40 8,32"/>
    <polygon points="40,14 24,22 24,40 40,32"/>
  </svg>`;
}

function buildTrackpadArt(kind: string): string {
  if (kind === 'rotate') {
    return `${buildWireCubeSvg(40, 1)}
      <div style="position:relative;width:110px;height:66px;border-radius:10px;border:1px solid rgba(255,255,255,0.22);background:rgba(47,123,246,0.12);display:flex;align-items:center;justify-content:center">
        <span style="position:absolute;top:-11px;left:-8px;padding:2px 8px;border-radius:6px;background:#2f7bf6;color:#fff;font-size:11px;font-weight:600">Click</span>
        <svg width="88" height="44" viewBox="0 0 88 44" fill="none">
          <path d="M12 18 7 22l5 4M76 18l5 4-5 4" stroke="#3b82f6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
          <circle cx="44" cy="22" r="15" stroke="#3b82f6" stroke-width="2" opacity="0.55"/>
          <circle cx="44" cy="22" r="7" fill="#2f7bf6"/>
        </svg>
      </div>`;
  }
  if (kind === 'pan') {
    return `${buildWireCubeSvg(40, 1)}
      <div style="width:110px;height:66px;border-radius:10px;border:1px solid rgba(255,255,255,0.22);background:rgba(255,255,255,0.03);display:flex;align-items:center;justify-content:center">
        <svg width="88" height="44" viewBox="0 0 88 44" fill="none">
          <path d="M12 18 7 22l5 4M76 18l5 4-5 4" stroke="#3b82f6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
          <circle cx="35" cy="22" r="7" fill="#2f7bf6"/>
          <circle cx="53" cy="22" r="7" fill="#2f7bf6"/>
        </svg>
      </div>`;
  }
  return `${buildWireCubeSvg(34, 0.85)}
    <div style="width:110px;height:66px;border-radius:10px;border:1px solid rgba(255,255,255,0.22);background:rgba(255,255,255,0.03);display:flex;align-items:center;justify-content:center">
      <svg width="88" height="50" viewBox="0 0 88 50" fill="none">
        <path d="M18 35v7h7M70 15V8h-7" stroke="#3b82f6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="35" cy="31" r="7" fill="#2f7bf6"/>
        <circle cx="53" cy="19" r="7" fill="#2f7bf6"/>
      </svg>
    </div>`;
}

function buildMouseArt(kind: string): string {
  const leftFill = kind === 'rotate' || kind === 'pan' ? '#2f7bf6' : 'none';
  const wheelFill = kind === 'zoom' ? '#2f7bf6' : 'none';
  const shiftBadge =
    kind === 'pan'
      ? `<span style="position:absolute;top:-4px;left:-14px;width:24px;height:24px;border-radius:6px;border:1px solid rgba(255,255,255,0.22);background:#232528;display:inline-flex;align-items:center;justify-content:center;font-size:12px;color:#f1f3f5">⇧</span>`
      : '';
  const arrows =
    kind === 'zoom'
      ? `<path d="M74 14l4-4 4 4M74 28l4 4 4-4" stroke="#3b82f6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`
      : `<path d="M10 26l-4 4 4 4M78 26l4 4-4 4" stroke="#3b82f6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `${buildWireCubeSvg(kind === 'zoom' ? 34 : 40, 1)}
    <div style="position:relative;display:flex;align-items:center;justify-content:center">
      ${shiftBadge}
      <svg width="88" height="68" viewBox="0 0 88 68" fill="none">
        ${arrows}
        <path d="M44 4 C31 4 24 12 24 26 L44 26 Z" fill="${leftFill}"/>
        <rect x="24" y="4" width="40" height="60" rx="20" stroke="rgba(255,255,255,0.38)" stroke-width="1.4"/>
        <line x1="24" y1="26" x2="64" y2="26" stroke="rgba(255,255,255,0.32)" stroke-width="1.2"/>
        <line x1="44" y1="4" x2="44" y2="26" stroke="rgba(255,255,255,0.32)" stroke-width="1.2"/>
        <rect x="40" y="9" width="8" height="14" rx="4" fill="${wheelFill}" stroke="rgba(255,255,255,0.55)" stroke-width="1.2"/>
      </svg>
    </div>`;
}

export function createViewBar({
  viewport,
  container,
  keptCubeEl,
  dragOverlayEl,
  settingsBackdropEl,
  initialPrefs,
  onSavePrefs,
  onUnitsChange,
  getPartsData,
  onSelectPart,
  partCommentAction,
  onFocusPart,
  onTogglePartVisibility,
  onIsolatePart,
  onShowAllParts,
  onExportPart,
  onRenamePart,
  onDuplicatePart,
  onSuppressPart,
  onDeletePart,
}: CreateViewBarOptions) {
  const s: {
    openTool: ViewBarTool;
    settingsOpen: boolean;
    settingsTab: string;
    inputTab: string;
    keptCube: boolean;
    savedViews: any[];
    explode: number;
    section: {active: boolean; axis: 'x' | 'y' | 'z'; offset: number; flipped: boolean; dragging: boolean};
    style: {translucent: boolean; partTints: boolean; edges: boolean; grid: boolean};
    floorGridStepMm: number;
    upAxis: 'Y' | 'Z';
    units: 'imperial' | 'metric';
    controlPreset: string;
    cameraMoved: boolean;
    partsQuery: string;
    expandedParts: Set<string>;
    expandedSubRows: Set<string>;
    jointsOpen: boolean;
    jointValues: Record<string, number>;
    paramOverrides: Record<string, string>;
    renamingPartId: string | null;
    previewSolid: string | null;
    previewXray: string | null;
  } = {
    openTool: null,
    settingsOpen: false,
    settingsTab: 'general', // 'general' | 'shortcuts'
    inputTab: 'trackpad', // 'trackpad' | 'mouse'
    keptCube: Boolean(initialPrefs?.keptCube),
    savedViews: Array.isArray(initialPrefs?.savedViews) ? [...initialPrefs.savedViews] : [],
    explode: 0,
    section: {
      active: false,
      axis: 'x',
      offset: 0.5,
      flipped: false,
      dragging: false,
    },
    style: {
      translucent: false,
      partTints: false,
      edges: true,
      grid: true,
    },
    floorGridStepMm: initialPrefs?.floorGridStepMm ?? 100, // 100 | 10 | 1000 | 0 (off)
    upAxis: initialPrefs?.upAxis === 'Y' ? 'Y' : 'Z',
    units: initialPrefs?.units === 'imperial' ? 'imperial' : 'metric',
    controlPreset: initialPrefs?.controlPreset || 'default',
    cameraMoved: false,
    partsQuery: '',
    expandedParts: new Set(),
    expandedSubRows: new Set(),
    jointsOpen: true,
    jointValues: {},
    paramOverrides: {},
    renamingPartId: null,
    previewSolid: null,
    previewXray: null,
  };

  let popCube: ViewCubeHandle | null = null;
  let keptCube: ViewCubeHandle | null = null;

  const persistPrefs = () => {
    onSavePrefs?.({
      keptCube: s.keptCube,
      savedViews: s.savedViews,
      floorGridStepMm: s.floorGridStepMm,
      upAxis: s.upAxis,
      units: s.units,
      controlPreset: s.controlPreset,
    });
  };

  const applySection = () => {
    if (!s.section.active) {
      viewport.setAxisSection(null);
      return;
    }
    const {axis, offset, flipped} = s.section;
    // The slider measures from min; the viewport measures from the removed side.
    viewport.setAxisSection(flipped ? offset : 1 - offset, {
      axis: ({x: 0, y: 1, z: 2} as const)[axis],
      flip: flipped,
    });
  };

  const isModified = () =>
    s.cameraMoved ||
    s.explode > 0 ||
    s.section.active ||
    s.style.translucent ||
    !s.style.edges ||
    s.upAxis !== 'Z';

  const getSectionPositionDisplay = () => {
    const b = viewport.bounds;
    const axisIdx = s.section.axis === 'x' ? 0 : s.section.axis === 'y' ? 1 : 2;
    const min = b?.min?.[axisIdx] ?? 0;
    const max = b?.max?.[axisIdx] ?? 1;
    const valWorld = min + (max - min) * s.section.offset;
    const valMm = valWorld * (viewport.worldToMm || 1000);
    if (s.units === 'imperial') {
      return {val: (valMm / MM_PER_IN).toFixed(2), unit: 'in'};
    }
    return {val: valMm.toFixed(2), unit: 'mm'};
  };

  const syncKeptCube = () => {
    if (s.keptCube) {
      keptCubeEl.hidden = false;
      if (!keptCube) {
        keptCubeEl.replaceChildren();
        keptCube = createViewCube(viewport);
        keptCubeEl.appendChild(keptCube.element);
      }
    } else {
      keptCubeEl.hidden = true;
      if (keptCube) {
        keptCube.destroy();
        keptCube = null;
      }
    }
  };

  const destroyPopCube = () => {
    if (popCube) {
      popCube.destroy();
      popCube = null;
    }
  };

  const stopSectionDrag = () => {
    s.section.dragging = false;
    dragOverlayEl.hidden = true;
  };

  const startSectionDrag = () => {
    if (!s.section.active) {
      s.section.active = true;
      applySection();
    }
    s.section.dragging = !s.section.dragging;
    dragOverlayEl.hidden = !s.section.dragging;
    render();
  };

  // Drag overlay pointer handling for Move cut
  let dragStartY = 0;
  let dragStartOffset = 0.5;
  let isPointerDragging = false;
  dragOverlayEl.addEventListener('pointerdown', (ev: PointerEvent) => {
    isPointerDragging = true;
    dragStartY = ev.clientY;
    dragStartOffset = s.section.offset;
    dragOverlayEl.setPointerCapture(ev.pointerId);
  });
  dragOverlayEl.addEventListener('pointermove', (ev: PointerEvent) => {
    if (!isPointerDragging) return;
    const delta = (dragStartY - ev.clientY) / 260;
    s.section.offset = Math.max(0.01, Math.min(0.99, dragStartOffset + delta));
    applySection();
    updateSectionLiveValues();
  });
  const endPointerDrag = () => {
    isPointerDragging = false;
  };
  dragOverlayEl.addEventListener('pointerup', endPointerDrag);
  dragOverlayEl.addEventListener('pointercancel', endPointerDrag);

  // Track camera changes for Reset pill (ignore programmatic resets & damping settle)
  let suppressCameraTrackUntil = 0;
  const resetCameraToHome = () => {
    suppressCameraTrackUntil = performance.now() + 350;
    if (typeof viewport.fitToView === 'function') {
      viewport.fitToView();
    } else if (typeof (viewport as any).resetView === 'function') {
      (viewport as any).resetView();
    }
    s.cameraMoved = false;
  };
  viewport.controls?.addEventListener('change', () => {
    if (performance.now() < suppressCameraTrackUntil) return;
    if (!s.cameraMoved) {
      s.cameraMoved = true;
      const resetBtn = container.querySelector('.v-reset');
      if (!resetBtn) render();
    }
  });

  const captureDisplayThumbnails = () => {
    try {
      const snap = viewport.captureThumbnail?.('image/jpeg');
      if (!snap) return;
      if (s.style.translucent) s.previewXray = snap;
      else s.previewSolid = snap;
    } catch {
      // ignore if canvas not ready
    }
  };

  const resetAll = () => {
    stopSectionDrag();
    s.openTool = null;
    s.explode = 0;
    viewport.setExplode(0);
    s.section.active = false;
    s.section.offset = 0.5;
    s.section.flipped = false;
    viewport.setAxisSection(null);
    s.style.translucent = false;
    s.style.edges = true;
    viewport.setStyle({translucent: false, edges: true});
    if (s.upAxis !== 'Z') {
      s.upAxis = 'Z';
      viewport.setUpAxis?.('Z');
    }
    resetCameraToHome();
    persistPrefs();
    render();
  };

  const toggleTool = (tool: ViewBarTool) => {
    if (tool === 'explode') {
      stopSectionDrag();
      if (s.explode > 0) {
        s.explode = 0;
        viewport.setExplode(0);
        s.openTool = null;
      } else if (s.openTool === 'explode') {
        s.openTool = null;
      } else {
        s.openTool = 'explode';
        s.explode = 0.5;
        viewport.setExplode(0.5);
      }
      render();
      return;
    }
    if (tool === 'section') {
      stopSectionDrag();
      if (s.section.active) {
        s.section.active = false;
        applySection();
        s.openTool = null;
      } else {
        s.openTool = 'section';
        s.section.active = true;
        applySection();
      }
      render();
      return;
    }
    if (s.openTool === tool) {
      s.openTool = null;
      stopSectionDrag();
    } else {
      stopSectionDrag();
      s.openTool = tool;
      if (tool === 'display') {
        captureDisplayThumbnails();
      }
    }
    render();
  };

  const toggleTranslucent = () => {
    s.style.translucent = !s.style.translucent;
    viewport.setStyle({translucent: s.style.translucent});
    requestAnimationFrame(() => {
      captureDisplayThumbnails();
      if (s.openTool === 'display') render();
    });
    render();
  };

  const updateSectionLiveValues = () => {
    const valEl = container.querySelector('#v-sec-val');
    const unitEl = container.querySelector('#v-sec-unit');
    const fillEl = container.querySelector<HTMLElement>('#v-sec-fill');
    const thumbEl = container.querySelector<HTMLElement>('#v-sec-thumb');
    const pos = getSectionPositionDisplay();
    if (valEl) valEl.textContent = pos.val;
    if (unitEl) unitEl.textContent = pos.unit;
    const pct = Math.max(0, Math.min(100, s.section.offset * 100));
    if (fillEl) fillEl.style.height = `${pct}%`;
    if (thumbEl) thumbEl.style.bottom = `${Math.max(8, Math.min(92, pct))}%`;
  };

  const updateExplodeLiveValues = () => {
    const valEl = container.querySelector('#v-exp-val');
    const fillEl = container.querySelector<HTMLElement>('#v-exp-fill');
    const thumbEl = container.querySelector<HTMLElement>('#v-exp-thumb');
    const pct = Math.round(s.explode * 100);
    if (valEl) valEl.textContent = String(pct);
    if (fillEl) fillEl.style.width = `${pct}%`;
    if (thumbEl) thumbEl.style.left = `${Math.max(8, Math.min(92, pct))}%`;
  };

  const attachFatHorizontalSlider = (
    trackEl: HTMLElement,
    _getVal: () => number,
    setVal: (val: number) => void,
  ) => {
    const applyFromEvent = (ev: PointerEvent) => {
      const rect = trackEl.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      setVal(ratio);
    };
    let active = false;
    trackEl.addEventListener('pointerdown', (ev: PointerEvent) => {
      active = true;
      trackEl.setPointerCapture(ev.pointerId);
      applyFromEvent(ev);
    });
    trackEl.addEventListener('pointermove', (ev: PointerEvent) => {
      if (active) applyFromEvent(ev);
    });
    const end = () => {
      if (active) {
        active = false;
        render();
      }
    };
    trackEl.addEventListener('pointerup', end);
    trackEl.addEventListener('pointercancel', end);
  };

  const attachFatVerticalSlider = (
    trackEl: HTMLElement,
    _getVal: () => number,
    setVal: (val: number) => void,
  ) => {
    const applyFromEvent = (ev: PointerEvent) => {
      const rect = trackEl.getBoundingClientRect();
      const ratio = Math.max(0.01, Math.min(0.99, 1 - (ev.clientY - rect.top) / rect.height));
      setVal(ratio);
    };
    let active = false;
    trackEl.addEventListener('pointerdown', (ev: PointerEvent) => {
      active = true;
      trackEl.setPointerCapture(ev.pointerId);
      applyFromEvent(ev);
    });
    trackEl.addEventListener('pointermove', (ev: PointerEvent) => {
      if (active) applyFromEvent(ev);
    });
    const end = () => {
      active = false;
    };
    trackEl.addEventListener('pointerup', end);
    trackEl.addEventListener('pointercancel', end);
  };

  /* ── Render Popouts ── */
  const renderViewsPopout = () => {
    const pop = document.createElement('div');
    pop.className = 'v-pop v-pop-views';

    const top = document.createElement('div');
    top.className = 'v-views-top';

    const left = document.createElement('div');
    left.className = 'v-views-left';

    const title = document.createElement('div');
    title.className = 'v-pop-title';
    title.style.marginBottom = '6px';
    title.textContent = 'Views';
    left.appendChild(title);

    const homeRow = document.createElement('button');
    homeRow.type = 'button';
    homeRow.className = 'v-views-row';
    homeRow.innerHTML = `<span>Home</span><span class="v-key">4</span>`;
    homeRow.addEventListener('click', () => {
      resetCameraToHome();
      render();
    });

    const fitRow = document.createElement('button');
    fitRow.type = 'button';
    fitRow.className = 'v-views-row';
    fitRow.innerHTML = `<span>Fit</span><span class="v-key">F</span>`;
    fitRow.addEventListener('click', () => viewport.fitCurrentView());

    const keepRow = document.createElement('div');
    keepRow.className = 'v-views-toggle-row';
    keepRow.innerHTML = `<span>Keep cube</span>`;
    const keepSwitch = document.createElement('button');
    keepSwitch.type = 'button';
    keepSwitch.className = `v-switch${s.keptCube ? ' is-on' : ''}`;
    keepSwitch.setAttribute('aria-pressed', String(s.keptCube));
    keepSwitch.addEventListener('click', () => {
      s.keptCube = !s.keptCube;
      persistPrefs();
      render();
    });
    keepRow.appendChild(keepSwitch);

    left.append(homeRow, fitRow, keepRow);

    const cubeSlot = document.createElement('div');
    cubeSlot.className = 'v-cube-slot';
    popCube = createViewCube(viewport);
    cubeSlot.appendChild(popCube.element);

    top.append(left, cubeSlot);
    pop.appendChild(top);

    const div = document.createElement('div');
    div.className = 'v-divider';
    pop.appendChild(div);

    const savedLabel = document.createElement('div');
    savedLabel.className = 'v-section-label';
    savedLabel.textContent = 'Saved views';
    pop.appendChild(savedLabel);

    if (s.savedViews.length > 0) {
      const list = document.createElement('div');
      list.className = 'v-saved-list';
      s.savedViews.forEach((sv, idx) => {
        const item = document.createElement('div');
        item.className = 'v-saved-item';
        const thumb = document.createElement('img');
        thumb.className = 'v-saved-thumb';
        thumb.src = sv.thumb || '';
        thumb.alt = sv.name;
        const meta = document.createElement('div');
        meta.className = 'v-saved-meta';
        meta.innerHTML = `<div class="v-saved-name">${sv.name}</div><div class="v-saved-sub">${sv.dirLabel || 'Corner'}</div>`;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'v-saved-del';
        del.title = 'Delete view';
        del.innerHTML = ICONS.close;
        del.addEventListener('click', ev => {
          ev.stopPropagation();
          s.savedViews.splice(idx, 1);
          persistPrefs();
          render();
        });
        item.addEventListener('click', () => {
          if (sv.pose) viewport.setCameraPose(sv.pose);
        });
        item.append(thumb, meta, del);
        list.appendChild(item);
      });
      pop.appendChild(list);
    }

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'v-save-btn';
    saveBtn.innerHTML = `${ICONS.plus}<span>Save this view</span>`;
    saveBtn.addEventListener('click', () => {
      const pose = viewport.getCameraPose();
      const thumb = viewport.captureThumbnail?.('image/jpeg') || '';
      s.savedViews.push({
        id: String(Date.now()),
        name: `View ${s.savedViews.length + 1}`,
        dirLabel: directionLabel(pose),
        pose,
        thumb,
      });
      persistPrefs();
      render();
    });
    pop.appendChild(saveBtn);

    return pop;
  };

  const renderExplodePopout = () => {
    const pop = document.createElement('div');
    pop.className = 'v-pop v-pop-explode';
    pop.innerHTML = `
      <div class="v-pop-head">
        <span class="v-pop-title">Explode</span>
        <span class="v-key-group"><span class="v-key">⇧</span><span class="v-key">E</span></span>
      </div>
    `;

    const row = document.createElement('div');
    row.className = 'v-explode-row';

    const lbl = document.createElement('span');
    lbl.className = 'v-field-label';
    lbl.textContent = 'Amount';

    const pct = Math.round(s.explode * 100);
    const pill = document.createElement('div');
    pill.className = 'v-num-pill';
    pill.innerHTML = `<span class="v-num-val" id="v-exp-val">${pct}</span><span class="v-num-unit">%</span>`;

    const track = document.createElement('div');
    track.className = 'v-fat-h';
    track.innerHTML = `
      <div class="v-fat-h-fill" id="v-exp-fill" style="width:${pct}%"></div>
      <div class="v-fat-h-thumb" id="v-exp-thumb" style="left:${Math.max(8, Math.min(92, pct))}%"></div>
    `;
    attachFatHorizontalSlider(
      track,
      () => s.explode,
      val => {
        s.explode = val;
        viewport.setExplode(val);
        updateExplodeLiveValues();
      },
    );

    row.append(lbl, pill, track);
    pop.appendChild(row);
    return pop;
  };

  const renderSectionPopout = () => {
    const pop = document.createElement('div');
    pop.className = 'v-pop v-pop-section';

    const grid = document.createElement('div');
    grid.className = 'v-section-grid';

    const left = document.createElement('div');
    left.className = 'v-section-controls';

    const head = document.createElement('div');
    head.className = 'v-pop-head';
    head.style.marginBottom = '2px';
    head.innerHTML = `<span class="v-pop-title">Section</span><span class="v-key">X</span>`;
    left.appendChild(head);

    const pos = getSectionPositionDisplay();
    const posRow = document.createElement('div');
    posRow.className = 'v-section-row';
    posRow.innerHTML = `
      <span class="v-field-label">Position</span>
      <div class="v-num-pill">
        <span class="v-num-val" id="v-sec-val">${pos.val}</span>
        <span class="v-num-unit" id="v-sec-unit">${pos.unit}</span>
      </div>
    `;
    left.appendChild(posRow);

    const axisRow = document.createElement('div');
    axisRow.className = 'v-section-row';
    axisRow.innerHTML = `<span class="v-field-label">Axis</span>`;
    const seg = document.createElement('div');
    seg.className = 'v-seg';
    for (const ax of ['x', 'y', 'z']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `v-seg-btn${s.section.axis === ax ? ' is-active' : ''}`;
      b.textContent = ax.toUpperCase();
      b.addEventListener('click', () => {
        s.section.active = true;
        s.section.axis = ax as 'x' | 'y' | 'z';
        applySection();
        render();
      });
      seg.appendChild(b);
    }
    axisRow.appendChild(seg);
    left.appendChild(axisRow);

    const actions = document.createElement('div');
    actions.className = 'v-section-actions';

    const moveBtn = document.createElement('button');
    moveBtn.type = 'button';
    moveBtn.className = `v-action-btn${s.section.dragging ? ' is-active' : ''}`;
    moveBtn.textContent = 'Move cut';
    moveBtn.addEventListener('click', startSectionDrag);

    const flipBtn = document.createElement('button');
    flipBtn.type = 'button';
    flipBtn.className = 'v-action-btn';
    flipBtn.textContent = 'Flip';
    flipBtn.addEventListener('click', () => {
      s.section.active = true;
      s.section.flipped = !s.section.flipped;
      applySection();
      render();
    });

    actions.append(moveBtn, flipBtn);
    left.appendChild(actions);

    const pct = Math.max(0, Math.min(100, s.section.offset * 100));
    const track = document.createElement('div');
    track.className = 'v-fat-v';
    track.innerHTML = `
      <div class="v-fat-v-fill" id="v-sec-fill" style="height:${pct}%"></div>
      <div class="v-fat-v-thumb" id="v-sec-thumb" style="bottom:${Math.max(8, Math.min(92, pct))}%"></div>
    `;
    attachFatVerticalSlider(
      track,
      () => s.section.offset,
      val => {
        s.section.active = true;
        s.section.offset = val;
        applySection();
        updateSectionLiveValues();
      },
    );

    grid.append(left, track);
    pop.appendChild(grid);
    return pop;
  };

  const renderDisplayPopout = () => {
    const pop = document.createElement('div');
    pop.className = 'v-pop v-pop-display';
    pop.innerHTML = `
      <div class="v-pop-head">
        <span class="v-pop-title">Display</span>
        <span class="v-key-group"><span class="v-key">⇧</span><span class="v-key">T</span></span>
      </div>
    `;

    const cards = document.createElement('div');
    cards.className = 'v-mode-cards';

    const fallbackThumb = s.previewSolid || s.previewXray || '';
    const solidCard = document.createElement('button');
    solidCard.type = 'button';
    solidCard.className = `v-mode-card${!s.style.translucent ? ' is-active' : ''}`;
    solidCard.innerHTML = `
      <div class="v-mode-thumb">${s.previewSolid || fallbackThumb ? `<img src="${s.previewSolid || fallbackThumb}" alt="Solid preview" />` : buildWireCubeSvg(44, 1)}</div>
      <span>Solid</span>
    `;
    solidCard.addEventListener('click', () => {
      if (s.style.translucent) toggleTranslucent();
    });

    const xrayCard = document.createElement('button');
    xrayCard.type = 'button';
    xrayCard.className = `v-mode-card is-transparent${s.style.translucent ? ' is-active' : ''}`;
    xrayCard.innerHTML = `
      <div class="v-mode-thumb">${s.previewXray || fallbackThumb ? `<img src="${s.previewXray || fallbackThumb}" alt="Transparent preview" />` : buildWireCubeSvg(44, 1)}</div>
      <span>Transparent</span>
    `;
    xrayCard.addEventListener('click', () => {
      if (!s.style.translucent) toggleTranslucent();
    });

    cards.append(solidCard, xrayCard);
    pop.appendChild(cards);

    // Show edges
    const edgesRow = document.createElement('div');
    edgesRow.className = 'v-disp-row';
    edgesRow.innerHTML = `<span>Show edges</span>`;
    const edgesSw = document.createElement('button');
    edgesSw.type = 'button';
    edgesSw.className = `v-switch${s.style.edges ? ' is-on' : ''}`;
    edgesSw.addEventListener('click', () => {
      s.style.edges = !s.style.edges;
      viewport.setStyle({edges: s.style.edges});
      render();
    });
    edgesRow.appendChild(edgesSw);
    pop.appendChild(edgesRow);

    const div1 = document.createElement('div');
    div1.className = 'v-divider';
    pop.appendChild(div1);

    // Floor grid
    const gridRow = document.createElement('div');
    gridRow.className = 'v-disp-row';
    gridRow.innerHTML = `<span>Floor grid</span>`;
    const gridSel = document.createElement('select');
    gridSel.className = 'v-disp-select';
    const gridOpts = [
      ['100', 'Auto (100 mm)'],
      ['10', '10 mm'],
      ['1000', '1000 mm'],
      ['0', 'Off'],
    ];
    for (const [val, label] of gridOpts) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      if (String(s.floorGridStepMm) === val) o.selected = true;
      gridSel.appendChild(o);
    }
    gridSel.addEventListener('change', () => {
      const v = Number(gridSel.value);
      s.floorGridStepMm = v;
      s.style.grid = v > 0;
      viewport.setFloorGridStepMm?.(v === 0 ? null : v);
      persistPrefs();
      render();
    });
    gridRow.appendChild(gridSel);
    pop.appendChild(gridRow);

    // Up axis
    const upRow = document.createElement('div');
    upRow.className = 'v-disp-row';
    upRow.innerHTML = `<span>Up axis</span>`;
    const upSeg = document.createElement('div');
    upSeg.className = 'v-seg';
    for (const ax of ['Y', 'Z'] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `v-seg-btn${s.upAxis === ax ? ' is-active' : ''}`;
      b.textContent = ax;
      b.addEventListener('click', () => {
        if (s.upAxis === ax) return;
        s.upAxis = ax;
        viewport.setUpAxis?.(ax);
        persistPrefs();
        render();
      });
      upSeg.appendChild(b);
    }
    upRow.appendChild(upSeg);
    pop.appendChild(upRow);

    // Units
    const unitsRow = document.createElement('div');
    unitsRow.className = 'v-disp-row';
    unitsRow.innerHTML = `<span>Units</span>`;
    const unitsSel = document.createElement('select');
    unitsSel.className = 'v-disp-select';
    for (const [val, label] of [
      ['metric', 'Metric'],
      ['imperial', 'Imperial'],
    ]) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      if (s.units === val) o.selected = true;
      unitsSel.appendChild(o);
    }
    unitsSel.addEventListener('change', () => {
      s.units = unitsSel.value === 'imperial' ? 'imperial' : 'metric';
      persistPrefs();
      onUnitsChange?.(s.units);
      render();
    });
    unitsRow.appendChild(unitsSel);
    pop.appendChild(unitsRow);

    const div2 = document.createElement('div');
    div2.className = 'v-divider';
    pop.appendChild(div2);

    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'v-settings-link';
    settingsBtn.innerHTML = `${ICONS.gear}<span>Settings</span>`;
    settingsBtn.addEventListener('click', () => {
      s.openTool = null;
      s.settingsOpen = true;
      render();
      renderSettingsModal();
    });
    pop.appendChild(settingsBtn);

    return pop;
  };

  let partTooltipEl: HTMLDivElement | null = null;
  const hidePartTooltip = () => {
    if (partTooltipEl) {
      partTooltipEl.remove();
      partTooltipEl = null;
    }
  };

  let ctxMenuEl: HTMLDivElement | null = null;
  const closeContextMenu = () => {
    if (ctxMenuEl) {
      ctxMenuEl.remove();
      ctxMenuEl = null;
    }
  };

  const openContextMenu = (partId: string, clientX: number, clientY: number, point?: number[]) => {
    hidePartTooltip();
    closeContextMenu();
    const data = getPartsData?.() || {
      parts: [],
      hiddenParts: new Set(),
      suppressedParts: new Set(),
    };
    const part = data.parts.find(p => p.id === partId);
    if (!part) return;

    const isHidden = data.hiddenParts?.has(partId);
    const isSuppressed = data.suppressedParts?.has(partId);
    const onlyVisible =
      !isHidden &&
      data.parts.length > 1 &&
      data.hiddenParts?.size === data.parts.length - 1;

    const menu = document.createElement('div');
    menu.className = 'v-ctx-menu';
    menu.setAttribute('role', 'menu');
    menu.addEventListener('click', ev => ev.stopPropagation());
    menu.addEventListener('contextmenu', ev => ev.preventDefault());

    const addItem = (label: string, onClick: () => void, opts: {danger?: boolean} = {}) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `v-ctx-item${opts.danger ? ' is-danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      btn.textContent = label;
      btn.addEventListener('click', () => {
        closeContextMenu();
        onClick();
      });
      menu.appendChild(btn);
    };

    const addSep = () => {
      const sep = document.createElement('div');
      sep.className = 'v-ctx-sep';
      menu.appendChild(sep);
    };

    const comment = partCommentAction?.(partId, point);
    if (comment) {
      addItem('Comment', comment);
      addSep();
    }

    // Group 1: Isolate / Hide / Zoom / Export
    addItem(onlyVisible ? 'Show all parts' : 'Isolate', () => {
      if (onlyVisible) onShowAllParts?.();
      else onIsolatePart?.(partId);
      render();
    });
    addItem(isHidden ? 'Show part' : 'Hide part', () => {
      onTogglePartVisibility?.(partId);
      render();
    });
    addItem('Zoom to part', () => {
      onFocusPart?.(partId);
    });
    addItem('Export part', () => {
      onExportPart?.(partId);
    });

    if (!data.native) {
      addSep();

      // Group 2: Rename / Duplicate / Suppress
      addItem('Rename part', () => {
        s.openTool = 'parts';
        s.renamingPartId = partId;
        render();
      });
      addItem('Duplicate part', () => {
        onDuplicatePart?.(partId);
        render();
      });
      addItem(isSuppressed ? 'Unsuppress part' : 'Suppress part', () => {
        onSuppressPart?.(partId);
        render();
      });

      addSep();

      // Group 3: Delete
      addItem(
        'Delete part',
        () => {
          onDeletePart?.(partId);
          render();
        },
        {danger: true}
      );
    }

    document.body.appendChild(menu);
    const mr = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - mr.width - 8, clientX - mr.width + 12 > 8 && clientX > window.innerWidth - mr.width - 24 ? clientX - mr.width : clientX));
    const top = Math.max(8, Math.min(window.innerHeight - mr.height - 8, clientY));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    ctxMenuEl = menu;
  };

  window.addEventListener('pointerdown', ev => {
    if (ctxMenuEl && !ctxMenuEl.contains(ev.target as Node | null)) closeContextMenu();
  });
  window.addEventListener('blur', closeContextMenu);
  window.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && ctxMenuEl) {
      closeContextMenu();
    }
  });
  const showPartTooltip = (anchorEl: HTMLElement, name: string, mat?: string) => {
    hidePartTooltip();
    const tip = document.createElement('div');
    tip.className = 'v-part-tooltip';
    const l1 = document.createElement('div');
    l1.textContent = name;
    tip.appendChild(l1);
    if (mat) {
      const l2 = document.createElement('div');
      l2.className = 'v-part-tooltip-mat';
      l2.textContent = mat;
      tip.appendChild(l2);
    }
    document.body.appendChild(tip);
    const r = anchorEl.getBoundingClientRect();
    const tr = tip.getBoundingClientRect();
    const left = Math.min(window.innerWidth - tr.width - 8, Math.max(8, r.right - tr.width));
    const top = Math.min(window.innerHeight - tr.height - 8, r.bottom + 4);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    partTooltipEl = tip;
  };

  const formatParamLabel = (key: unknown): string =>
    String(key || '')
      .replace(/[_-]+/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());

  const buildPartSubRows = (part: ViewBarPart, meta: any) => {
    const isImp = s.units === 'imperial';
    const mul = isImp ? 1 / 25.4 : 1;
    const unit = isImp ? 'in' : 'mm';
    const fmt = (v: unknown): string => {
      const n = Number(v);
      if (!Number.isFinite(n)) return String(v);
      return isImp ? (n * mul).toFixed(2) : Number(n.toFixed(1)).toString();
    };

    const subRows = [];

    if (part.finish) {
      subRows.push({
        id: 'finish',
        title: 'Visual finish',
        kind: 'Appearance',
        fields: [{label: 'Finish', value: part.finish.replaceAll('-', ' '), unit: ''}],
      });
    }

    // 1. Envelope / Dimensions (from sizeMm or bounds)
    const sc = viewport.worldToMm || 1000;
    const sizeMm: [number, number, number] | null = part.sizeMm
      ? part.sizeMm
      : part.bounds
        ? [
            (part.bounds.max[0] - part.bounds.min[0]) * sc,
            (part.bounds.max[1] - part.bounds.min[1]) * sc,
            (part.bounds.max[2] - part.bounds.min[2]) * sc,
          ]
        : null;
    if (sizeMm) {
      subRows.push({
        id: 'envelope',
        title: 'Envelope',
        kind: 'Bounds',
        fields: [
          {label: 'Length (X)', value: fmt(sizeMm[0]), unit},
          {label: 'Width (Y)', value: fmt(sizeMm[1]), unit},
          {label: 'Height (Z)', value: fmt(sizeMm[2]), unit},
        ],
      });
    }

    // 2. Spine Parameters (numeric params with units)
    if (meta.parameters && meta.parameters.length > 0) {
      const numFields = [];
      for (const p of meta.parameters) {
        if (p.key === 'part') continue;
        const isLen = p.unit === 'mm' && Number.isFinite(Number(p.value));
        numFields.push({
          label: formatParamLabel(p.key),
          value: isLen ? fmt(Number(p.value)) : p.value,
          unit: isLen ? unit : p.unit || '',
        });
      }
      if (numFields.length > 0) {
        subRows.push({
          id: 'parameters',
          title: 'Parameters',
          kind: 'Spine',
          fields: numFields,
        });
      }
    }

    // 3. Ports / Interfaces (from spine.yaml)
    if (meta.ports && meta.ports.length > 0) {
      subRows.push({
        id: 'ports',
        title: 'Interfaces',
        kind: `${meta.ports.length} port${meta.ports.length === 1 ? '' : 's'}`,
        fields: meta.ports.map((pt: {id: string; kind?: string}) => ({
          label: formatParamLabel(pt.id),
          value: pt.kind || 'mechanical',
          unit: '',
        })),
      });
    }

    return subRows;
  };

  const renderHiddenPopout = () => {
    const pop = document.createElement('div');
    pop.className = 'v-pop v-pop-hidden';

    const data = getPartsData?.() || {parts: [], hiddenParts: new Set()};
    const hiddenList = data.parts.filter(p => data.hiddenParts.has(p.id));

    const listEl = document.createElement('div');
    listEl.className = 'v-hidden-list';

    for (const part of hiddenList) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'v-hidden-item';
      btn.innerHTML = `<span></span>${ICONS.eye}`;
      btn.querySelector('span')!.textContent = formatPartLabel(part);
      btn.title = 'Show part';
      btn.addEventListener('click', () => {
        onTogglePartVisibility?.(part.id);
        const nextHidden = getPartsData?.()?.hiddenParts?.size ?? 0;
        if (nextHidden === 0 && s.openTool === 'hidden') s.openTool = null;
        render();
      });
      listEl.appendChild(btn);
    }
    pop.appendChild(listEl);

    const showAll = document.createElement('button');
    showAll.type = 'button';
    showAll.className = 'v-hidden-showall';
    showAll.textContent = 'Show all hidden parts';
    showAll.addEventListener('click', () => {
      onShowAllParts?.();
      s.openTool = null;
      render();
    });
    pop.appendChild(showAll);

    return pop;
  };

  const renderPartsPopout = () => {
    hidePartTooltip();
    const pop = document.createElement('div');
    pop.className = 'v-pop v-pop-parts';

    const data = getPartsData?.() || {
      parts: [],
      spine: {parts: {}},
      selectedPartId: null,
      hiddenParts: new Set(),
    };

    const lookupMeta = (id: string) =>
      data.spine?.parts?.[id] ||
      data.spine?.parts?.[id.replace(/:d+$/, '')] ||
      data.spine?.parts?.[id.replace(/1$/, '')] ||
      {};

    const lookupCatalogMat = (query?: string): {label: string; densityGCm3: number} | null => {
      if (!query) return null;
      const cat = (data.spine as any)?.materialCatalog as Record<string, {label: string; densityGCm3: number}> | undefined;
      if (!cat) return null;
      const q = query.trim().toLowerCase();
      if (cat[q]) return cat[q];
      for (const entry of Object.values(cat)) {
        if (entry.label.toLowerCase() === q || entry.label.toLowerCase().includes(q)) return entry;
      }
      return null;
    };

    const inferMaterial = (part: ViewBarPart, meta: any): {label: string; densityGCm3: number} => {
      if (data.native) return {label: meta.material || 'Unspecified', densityGCm3: 0};
      const rawMat = part.material || '';
      const isGenericMeshMat =
        !rawMat ||
        rawMat === 'default' ||
        rawMat === part.id ||
        rawMat === part.id.replace(/1$/, '') ||
        rawMat.startsWith('step_mat_') ||
        rawMat.startsWith('Custom(') ||
        rawMat === 'ASSEMBLY' ||
        rawMat.includes('_');
      const explicit = meta.material || (!isGenericMeshMat ? rawMat : '');
      if (explicit) {
        return lookupCatalogMat(explicit) || {label: explicit, densityGCm3: 1.0};
      }
      const id = (part.id || '').toLowerCase();
      const tokens = id.split(/[^a-z0-9]+/).filter(Boolean);
      const hasToken = (...ws: string[]) => ws.some(w => tokens.includes(w));
      if (hasToken('fastener', 'screw', 'bolt', 'washer', 'nut')) {
        return lookupCatalogMat('stainless-304') || lookupCatalogMat('304-stainless') || {label: 'Stainless Steel (A2)', densityGCm3: 7.9};
      }
      if (hasToken('bumper') || (hasToken('olympic') && hasToken('plate'))) {
        return lookupCatalogMat('tpu') || {label: 'Vulcanized Rubber', densityGCm3: 1.35};
      }
      if (hasToken('esp32', 'pcb', 'pcba', 'encoder', 'jack', 'motor', 'led', 'ic', 'mcu', 'sensor', 'antenna', 'usb', 'sma', 'lna', 'rf') || /^u\d+$/.test(tokens[0] || '')) {
        return {label: 'Electronics', densityGCm3: 2.1};
      }
      const projectDefault = (data.spine as any)?.defaultMaterial as {label: string; densityGCm3: number} | undefined;
      if (projectDefault?.label) {
        return projectDefault;
      }
      return {label: 'Unspecified', densityGCm3: 1.0};
    };

    const cleanPartId = (id: string): string => {
      if (data.spine?.parts?.[id]) return id;
      const noColon = id.replace(/:\d+$/, '');
      if (data.spine?.parts?.[noColon]) return noColon;
      // SolidCraft GLB exports turn ":1" occurrence suffixes into trailing "1" (e.g. "base_upper_shell1", "m31")
      const noOne = noColon.replace(/1$/, '');
      if (noOne !== noColon && (data.spine?.parts?.[noOne] || /[a-z0-9]1$/i.test(noColon))) {
        return noOne;
      }
      return noColon;
    };

    const groupBaseKey = (part: ViewBarPart): {key: string; label: string} => {
      if (data.native) return {key: part.id, label: formatPartLabel(part)};
      const norm = cleanPartId(part.id);
      // Group fastener kits of the same metric size (e.g. fasteners_*_m3 -> "M3 fasteners ×4")
      const fastMatch = /^fasteners_.*_(m\d+(?:\.\d+)?)$/i.exec(norm);
      if (fastMatch) {
        const sz = fastMatch[1].toUpperCase();
        return {key: `fasteners_${sz}`, label: `${sz} fasteners`};
      }
      // Group any numbered/instanced repeated parts (e.g. blade_0..6 -> "Blade ×7", rubber_foot_0..3 -> "Rubber foot ×4")
      const stripped = norm.replace(/(?:[_:\s-]\d+)$/, '');
      const baseId = stripped.length >= 2 ? stripped : norm;
      const lbl = formatPartLabel({...part, id: baseId, label: part.label ? part.label.replace(/(?:[_:\s-]\d+)$/, '').trim() : undefined});
      return {key: lbl.toLowerCase(), label: lbl};
    };

    const listEl = document.createElement('div');
    listEl.className = 'v-parts-list';
    listEl.addEventListener('scroll', hidePartTooltip, {passive: true});
    pop.appendChild(listEl);

    const populateList = () => {
      hidePartTooltip();
      const frag = document.createDocumentFragment();

      // Group repeated / numbered parts (e.g. blade_0..6 -> Blade ×7)
      type PartBucket = {key: string; label: string; parts: ViewBarPart[]};
      const buckets: PartBucket[] = [];
      const bucketMap = new Map<string, PartBucket>();
      for (const part of data.parts) {
        const {key, label} = groupBaseKey(part);
        let bucket = bucketMap.get(key);
        if (!bucket) {
          bucket = {key, label, parts: []};
          bucketMap.set(key, bucket);
          buckets.push(bucket);
        }
        bucket.parts.push(part);
      }

      for (const bucket of buckets) {
        const part = bucket.parts[0];
        const count = bucket.parts.length;
        const meta = lookupMeta(part.id);
        const label = bucket.label;
        const matInfo = inferMaterial(part, meta);
        const matName = matInfo.label;

        const isSelected = bucket.parts.some(p => data.selectedPartId === p.id);
        const isHidden = bucket.parts.every(p => data.hiddenParts.has(p.id));
        const isSuppressed = bucket.parts.every(p => data.suppressedParts?.has(p.id));
        const isExpanded = s.expandedParts.has(bucket.key);
        const isRenaming = count === 1 && s.renamingPartId === part.id;

        const group = document.createElement('div');
        group.className = 'v-part-group';

        const row = document.createElement('div');
        row.className = `v-part-row${isSelected ? ' is-selected' : ''}${isHidden ? ' is-hidden' : ''}${isSuppressed ? ' is-suppressed' : ''}`;

        const chev = document.createElement('button');
        chev.type = 'button';
        chev.className = `v-part-chev${isExpanded ? ' is-open' : ''}`;
        chev.setAttribute('aria-label', isExpanded ? 'Collapse part' : 'Expand part');
        chev.innerHTML = ICONS.chevronRight;
        chev.addEventListener('click', ev => {
          ev.stopPropagation();
          if (s.expandedParts.has(bucket.key)) s.expandedParts.delete(bucket.key);
          else s.expandedParts.add(bucket.key);
          populateList();
        });

        const swatch = document.createElement('span');
        swatch.className = 'v-part-swatch';
        swatch.style.background = part.color || meta.color || '#8b95a5';
        if (part.finish) swatch.title = 'Visual finish: ' + part.finish.replaceAll('-', ' ');

        let nameEl;
        if (isRenaming) {
          const input = document.createElement('input');
          input.type = 'text';
          input.className = 'v-part-rename-input';
          input.value = label;
          const commit = () => {
            const next = input.value.trim();
            s.renamingPartId = null;
            if (next && next !== label) onRenamePart?.(part.id, next);
            render();
          };
          input.addEventListener('click', ev => ev.stopPropagation());
          input.addEventListener('keydown', ev => {
            ev.stopPropagation();
            if (ev.key === 'Enter') commit();
            else if (ev.key === 'Escape') {
              s.renamingPartId = null;
              render();
            }
          });
          input.addEventListener('blur', commit);
          requestAnimationFrame(() => {
            input.focus();
            input.select();
          });
          nameEl = input;
        } else {
          nameEl = document.createElement('span');
          nameEl.className = 'v-part-name';
          nameEl.textContent = label;
        }

        const multEl = count > 1 ? document.createElement('span') : null;
        if (multEl) {
          multEl.className = 'v-part-mult';
          multEl.textContent = `×${count}`;
        }

        const rightWrap = document.createElement('div');
        rightWrap.className = 'v-part-right';

        const matEl = document.createElement('span');
        matEl.className = 'v-part-mat';
        matEl.textContent = matName || meta.partNumber || '';

        const eye = document.createElement('button');
        eye.type = 'button';
        eye.className = 'v-part-eye';
        eye.setAttribute('aria-label', isHidden ? `Show ${label}` : `Hide ${label}`);
        eye.innerHTML = isHidden ? ICONS.eyeOff : ICONS.eye;
        eye.addEventListener('click', ev => {
          ev.stopPropagation();
          hidePartTooltip();
          for (const member of bucket.parts) {
            const memberHidden = data.hiddenParts.has(member.id);
            if (isHidden && memberHidden) onTogglePartVisibility?.(member.id);
            else if (!isHidden && !memberHidden) onTogglePartVisibility?.(member.id);
          }
          render();
        });

        rightWrap.append(matEl, eye);

        row.addEventListener('mouseenter', () => {
          showPartTooltip(row, count > 1 ? `${label} ×${count}` : label, matName || meta.partNumber || '');
        });
        row.addEventListener('mouseleave', hidePartTooltip);

        row.addEventListener('click', () => {
          onSelectPart?.(isSelected ? null : part.id);
          render();
        });

        row.addEventListener('dblclick', () => {
          onFocusPart?.(part.id);
          render();
        });

        row.addEventListener('contextmenu', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          openContextMenu(part.id, ev.clientX, ev.clientY);
        });

        if (multEl) row.append(chev, swatch, nameEl, multEl, rightWrap);
        else row.append(chev, swatch, nameEl, rightWrap);
        group.appendChild(row);

        if (isExpanded) {
          const childrenEl = document.createElement('div');
          childrenEl.className = 'v-part-children';

          const subRows = buildPartSubRows(part, meta);
          subRows.forEach((sr, idx) => {
            const subKey = `${part.id}::${sr.id}`;
            const isSubOpen = s.expandedSubRows.has(subKey);

            if (!isSubOpen) {
              const subEl = document.createElement('div');
              subEl.className = 'v-sub-row';
              subEl.innerHTML = `
                <span class="v-sub-idx">${idx + 1}</span>
                <span class="v-sub-title">${sr.title}</span>
                <span class="v-sub-kind">${sr.kind}</span>
              `;
              subEl.addEventListener('click', ev => {
                ev.stopPropagation();
                s.expandedSubRows.add(subKey);
                populateList();
              });
              childrenEl.appendChild(subEl);
            } else {
              const card = document.createElement('div');
              card.className = 'v-sub-card';

              const head = document.createElement('div');
              head.className = 'v-sub-card-head';
              head.innerHTML = `
                <span class="v-sub-idx">${idx + 1}</span>
                <span class="v-sub-title">${sr.title}</span>
                <span class="v-sub-kind v-sub-card-kind">${sr.kind}</span>
              `;

              const actions = document.createElement('div');
              actions.className = 'v-sub-card-actions';

              const focusBtn = document.createElement('button');
              focusBtn.type = 'button';
              focusBtn.className = 'v-sub-icon-btn';
              focusBtn.title = 'Zoom to part';
              focusBtn.innerHTML = ICONS.focus;
              focusBtn.addEventListener('click', ev => {
                ev.stopPropagation();
                onFocusPart?.(part.id);
              });

              const isoBtn = document.createElement('button');
              isoBtn.type = 'button';
              isoBtn.className = 'v-sub-icon-btn';
              isoBtn.title = 'Isolate part';
              isoBtn.innerHTML = ICONS.isolate;
              isoBtn.addEventListener('click', ev => {
                ev.stopPropagation();
                onIsolatePart?.(part.id);
                render();
              });

              const visBtn = document.createElement('button');
              visBtn.type = 'button';
              visBtn.className = 'v-sub-icon-btn';
              visBtn.title = isHidden ? 'Show part' : 'Hide part';
              visBtn.innerHTML = isHidden ? ICONS.eye : ICONS.eyeOff;
              visBtn.addEventListener('click', ev => {
                ev.stopPropagation();
                onTogglePartVisibility?.(part.id);
                render();
              });

              actions.append(focusBtn, isoBtn, visBtn);
              head.appendChild(actions);
              head.addEventListener('click', ev => {
                ev.stopPropagation();
                s.expandedSubRows.delete(subKey);
                populateList();
              });
              card.appendChild(head);

              for (const f of sr.fields) {
                const fieldEl = document.createElement('div');
                fieldEl.className = 'v-sub-field';

                const lbl = document.createElement('span');
                lbl.className = 'v-sub-field-label';
                lbl.textContent = f.label;

                const pill = document.createElement('span');
                pill.className = 'v-val-pill';
                const overrideKey = `${part.id}::${sr.id}::${f.label}`;
                const currentVal = data.native ? String(f.value) : s.paramOverrides[overrideKey] ?? String(f.value);
                const isNumeric = Number.isFinite(Number(currentVal)) && currentVal !== '';
                if (isNumeric && !data.native) {
                  const inp = document.createElement('input');
                  inp.type = 'text';
                  inp.inputMode = 'decimal';
                  inp.className = 'v-val-input';
                  inp.value = currentVal;
                  inp.addEventListener('click', ev => ev.stopPropagation());
                  inp.addEventListener('keydown', ev => {
                    ev.stopPropagation();
                    if (ev.key === 'Enter') inp.blur();
                  });
                  inp.addEventListener('change', () => {
                    const trimmed = inp.value.trim();
                    if (trimmed && Number.isFinite(Number(trimmed))) {
                      s.paramOverrides[overrideKey] = trimmed;
                    }
                  });
                  pill.appendChild(inp);
                } else {
                  const num = document.createElement('span');
                  num.className = 'v-val-num';
                  num.textContent = currentVal;
                  pill.appendChild(num);
                }
                if (f.unit) {
                  const u = document.createElement('span');
                  u.className = 'v-val-unit';
                  u.textContent = f.unit;
                  pill.appendChild(u);
                }

                fieldEl.append(lbl, pill);
                card.appendChild(fieldEl);
              }



              childrenEl.appendChild(card);
            }
          });

          group.appendChild(childrenEl);
        }

        frag.appendChild(group);
      }

      listEl.replaceChildren(frag);
      listEl.appendChild(footerWrap);
    };

    const footerWrap = document.createElement('div');
    footerWrap.className = 'v-parts-footer-wrap';

    // ── Scrollable Summary Footer (Total weight, Overall size, Units) ──
    const summaryEl = document.createElement('div');
    summaryEl.className = 'v-parts-summary';

    let estMassG = 0;
    const scMm = viewport.worldToMm || 1000;
    for (const p of data.parts) {
      const dims: [number, number, number] | null = p.sizeMm
        ? p.sizeMm
        : p.bounds
          ? [
              (p.bounds.max[0] - p.bounds.min[0]) * scMm,
              (p.bounds.max[1] - p.bounds.min[1]) * scMm,
              (p.bounds.max[2] - p.bounds.min[2]) * scMm,
            ]
          : null;
      if (dims) {
        const meta = lookupMeta(p.id);
        const {densityGCm3} = inferMaterial(p, meta);
        const bboxCm3 = (dims[0] * dims[1] * dims[2]) / 1000;
        // Hollow / non-brick fill factor estimate (~0.18 of bounding box)
        estMassG += bboxCm3 * 0.18 * densityGCm3;
      }
    }
    const weightText = estMassG >= 1000
      ? `About ${(estMassG / 1000).toFixed(2)} kg`
      : estMassG > 0
        ? `About ${Math.round(estMassG)} g`
        : '—';

    const b = viewport.bounds;
    const scale = viewport.worldToMm || 1000;
    const isImp = s.units === 'imperial';
    const dimUnit = isImp ? 'in' : 'mm';
    const fmtDim = (mm: number) => (isImp ? (mm / MM_PER_IN).toFixed(2) : Number(mm.toFixed(1)).toString());
    const sizeText = b
      ? `${fmtDim((b.max[0] - b.min[0]) * scale)} × ${fmtDim((b.max[1] - b.min[1]) * scale)} × ${fmtDim((b.max[2] - b.min[2]) * scale)} ${dimUnit}`
      : '—';

    const addSummaryRow = (label: string, valueEl: HTMLElement | string) => {
      const r = document.createElement('div');
      r.className = 'v-parts-summary-row';
      const l = document.createElement('span');
      l.className = 'v-parts-summary-label';
      l.textContent = label;
      r.appendChild(l);
      if (typeof valueEl === 'string') {
        const v = document.createElement('span');
        v.className = 'v-parts-summary-val';
        v.textContent = valueEl;
        r.appendChild(v);
      } else {
        r.appendChild(valueEl);
      }
      summaryEl.appendChild(r);
    };

    addSummaryRow('Total weight', weightText);
    addSummaryRow('Overall size', sizeText);

    const unitsSel = document.createElement('select');
    unitsSel.className = 'v-parts-units-select';
    unitsSel.innerHTML = `<option value="metric"${s.units === 'metric' ? ' selected' : ''}>Metric</option><option value="imperial"${s.units === 'imperial' ? ' selected' : ''}>Imperial</option>`;
    unitsSel.addEventListener('change', () => {
      s.units = unitsSel.value === 'imperial' ? 'imperial' : 'metric';
      persistPrefs();
      render();
    });
    addSummaryRow('Units', unitsSel);
    footerWrap.appendChild(summaryEl);

    // ── Collapsible Joints Section ──
    const joints: Array<{id: string; name: string; value: number; unit: string}> =
      Array.isArray((data.spine as any)?.joints) ? (data.spine as any).joints : [];
    if (joints.length > 0) {
      const jointsEl = document.createElement('div');
      jointsEl.className = 'v-joints-section';

      const jHead = document.createElement('button');
      jHead.type = 'button';
      jHead.className = 'v-joints-head';
      jHead.innerHTML = `<span class="v-joints-title">Joints <span class="v-joints-count">${joints.length}</span></span><span class="v-joints-chev${s.jointsOpen ? ' is-open' : ''}">${ICONS.chevronDown}</span>`;
      jHead.addEventListener('click', () => {
        s.jointsOpen = !s.jointsOpen;
        render();
      });
      jointsEl.appendChild(jHead);

      if (s.jointsOpen) {
        const jList = document.createElement('div');
        jList.className = 'v-joints-list';
        for (const j of joints) {
          const jr = document.createElement('div');
          jr.className = 'v-joint-row';
          const jl = document.createElement('span');
          jl.className = 'v-joint-name';
          jl.textContent = j.name;

          const pill = document.createElement('span');
          pill.className = 'v-val-pill';
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.inputMode = 'decimal';
          inp.className = 'v-val-input';
          inp.value = String(s.jointValues[j.id] ?? j.value ?? 0);
          inp.addEventListener('click', ev => ev.stopPropagation());
          inp.addEventListener('change', () => {
            const n = Number(inp.value.trim());
            if (Number.isFinite(n)) s.jointValues[j.id] = n;
          });
          const u = document.createElement('span');
          u.className = 'v-val-unit';
          u.textContent = j.unit || '°';
          pill.append(inp, u);

          jr.append(jl, pill);
          jList.appendChild(jr);
        }
        jointsEl.appendChild(jList);
      }
      footerWrap.appendChild(jointsEl);
    }

    populateList();
    return pop;
  };

  /* ── Render Settings Modal (Screenshots 3, 4, 5) ── */
  const renderSettingsModal = () => {
    if (!s.settingsOpen) {
      settingsBackdropEl.hidden = true;
      settingsBackdropEl.replaceChildren();
      return;
    }
    settingsBackdropEl.hidden = false;

    const modal = document.createElement('div');
    modal.className = 'sc-modal';
    modal.addEventListener('click', ev => ev.stopPropagation());

    const head = document.createElement('div');
    head.className = 'sc-modal-head';

    const title = document.createElement('div');
    title.className = 'sc-modal-title';
    title.textContent = 'Settings';

    const tabs = document.createElement('div');
    tabs.className = 'sc-modal-tabs';
    for (const [id, label] of [
      ['general', 'General'],
      ['shortcuts', 'Shortcuts'],
    ]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `sc-modal-tab${s.settingsTab === id ? ' is-active' : ''}`;
      b.textContent = label;
      b.addEventListener('click', () => {
        s.settingsTab = id;
        renderSettingsModal();
      });
      tabs.appendChild(b);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sc-modal-close';
    closeBtn.setAttribute('aria-label', 'Close settings');
    closeBtn.innerHTML = ICONS.close;
    closeBtn.addEventListener('click', () => {
      s.settingsOpen = false;
      renderSettingsModal();
    });

    head.append(title, tabs, closeBtn);
    modal.appendChild(head);

    if (s.settingsTab === 'general') {
      const subtabs = document.createElement('div');
      subtabs.className = 'sc-subtabs';
      for (const [id, label] of [
        ['trackpad', 'Trackpad'],
        ['mouse', 'Mouse'],
      ]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `sc-subtab${s.inputTab === id ? ' is-active' : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => {
          s.inputTab = id;
          renderSettingsModal();
        });
        subtabs.appendChild(b);
      }
      modal.appendChild(subtabs);

      const grid = document.createElement('div');
      grid.className = 'sc-gesture-grid';
      const cards =
        s.inputTab === 'trackpad'
          ? [
              ['rotate', 'Rotate', 'Click and drag<br/>or Shift + swipe'],
              ['pan', 'Pan', 'Two-finger swipe<br/>or Shift + drag'],
              ['zoom', 'Zoom', 'Pinch'],
            ]
          : [
              ['rotate', 'Rotate', 'Click and drag<br/>or middle-drag'],
              ['pan', 'Pan', 'Shift + click and drag<br/>or right-drag'],
              ['zoom', 'Zoom', 'Scroll'],
            ];

      for (const [kind, label, desc] of cards) {
        const c = document.createElement('div');
        c.className = 'sc-gesture-card';
        c.innerHTML = `
          <div class="sc-gesture-art">${s.inputTab === 'trackpad' ? buildTrackpadArt(kind) : buildMouseArt(kind)}</div>
          <div class="sc-gesture-title">${label}</div>
          <div class="sc-gesture-sub">${desc}</div>
        `;
        grid.appendChild(c);
      }
      modal.appendChild(grid);

      // Controls row
      const ctrlRow = document.createElement('div');
      ctrlRow.className = 'sc-settings-row';
      ctrlRow.innerHTML = `<span>Controls</span>`;
      const ctrlSeg = document.createElement('div');
      ctrlSeg.className = 'v-seg';
      for (const [id, label] of [
        ['default', 'Default'],
        ['onshape', 'Onshape'],
        ['solidworks', 'SolidWorks'],
        ['nx', 'NX'],
        ['catia', 'CATIA'],
      ]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `v-seg-btn${s.controlPreset === id ? ' is-active' : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => {
          s.controlPreset = id;
          viewport.setControlPreset?.(id);
          persistPrefs();
          renderSettingsModal();
        });
        ctrlSeg.appendChild(b);
      }
      ctrlRow.appendChild(ctrlSeg);
      modal.appendChild(ctrlRow);

      // Units row
      const unitRow = document.createElement('div');
      unitRow.className = 'sc-settings-row';
      unitRow.innerHTML = `<span>Units for this design</span>`;
      const unitSel = document.createElement('select');
      unitSel.className = 'v-disp-select';
      for (const [val, label] of [
        ['metric', 'Metric'],
        ['imperial', 'Imperial'],
      ]) {
        const o = document.createElement('option');
        o.value = val;
        o.textContent = label;
        if (s.units === val) o.selected = true;
        unitSel.appendChild(o);
      }
      unitSel.addEventListener('change', () => {
        s.units = unitSel.value === 'imperial' ? 'imperial' : 'metric';
        persistPrefs();
        onUnitsChange?.(s.units);
        render();
      });
      unitRow.appendChild(unitSel);
      modal.appendChild(unitRow);
    } else {
      // Shortcuts tab (Screenshot 3)
      const layout = document.createElement('div');
      layout.className = 'sc-shortcuts-layout';

      const leftCol = document.createElement('div');
      leftCol.className = 'sc-shortcuts-col';

      const groups = [
        {
          title: 'Tools',
          items: [
            ['Select', ['V'], `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m4 4 7 17 2.5-6.5L20 12 4 4Z"/></svg>`],
            ['Transparent', ['⇧', 'T'], ICONS.displayXray],
            ['Parts', ['P'], ICONS.explodeOff],
            ['Reset', ['0'], `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`],
          ],
        },
        {
          title: 'Look inside',
          items: [
            ['Section', ['X'], ICONS.section],
            ['Explode', ['⇧', 'E'], ICONS.explodeOn],
            ['Hide', ['H'], ICONS.eyeOff],
            ['Isolate', ['I'], `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/></svg>`],
          ],
        },
        {
          title: 'Selection',
          items: [
            ['Zoom to', ['Z'], `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M11 8v6M8 11h6"/></svg>`],
            ['Show all', ['A'], ICONS.eye],
            ['Home view', ['4'], ICONS.views],
            ['Settings', [','], ICONS.gear],
          ],
        },
      ];

      for (const g of groups) {
        const card = document.createElement('div');
        card.className = 'sc-shortcut-group';
        card.innerHTML = `<div class="sc-shortcut-group-title">${g.title}</div>`;
        const itemsEl = document.createElement('div');
        itemsEl.className = 'sc-shortcut-items';
        for (const [label, keys, icon] of g.items) {
          const tile = document.createElement('div');
          tile.className = 'sc-shortcut-tile';
          tile.innerHTML = `
            ${icon}
            <span class="sc-shortcut-tile-label">${label}</span>
            <span class="v-key-group">${(Array.isArray(keys) ? keys : [keys]).map((k: string) => `<span class="v-key">${k}</span>`).join('')}</span>
          `;
          itemsEl.appendChild(tile);
        }
        card.appendChild(itemsEl);
        leftCol.appendChild(card);
      }

      const viewsCard = document.createElement('div');
      viewsCard.className = 'sc-views-card';
      viewsCard.innerHTML = `
        <div class="sc-shortcut-group-title">Views</div>
        <div class="sc-views-cube-art">
          <svg width="160" height="172" viewBox="0 0 160 172" fill="none">
            <polygon points="80,10 148,48 80,86 12,48" fill="rgba(255,255,255,0.03)" stroke="rgba(255,255,255,0.34)" stroke-width="1.3"/>
            <polygon points="12,48 80,86 80,162 12,124" fill="rgba(255,255,255,0.02)" stroke="rgba(255,255,255,0.34)" stroke-width="1.3"/>
            <polygon points="148,48 80,86 80,162 148,124" fill="rgba(255,255,255,0.01)" stroke="rgba(255,255,255,0.34)" stroke-width="1.3"/>
            <rect x="68" y="26" width="24" height="22" rx="6" fill="#232528" stroke="rgba(255,255,255,0.22)"/>
            <text x="80" y="41" text-anchor="middle" fill="#d4d7dc" font-size="12" font-weight="500">2</text>
            <text x="80" y="64" text-anchor="middle" fill="#f1f3f5" font-size="12">Top</text>
            <rect x="34" y="88" width="24" height="22" rx="6" fill="#232528" stroke="rgba(255,255,255,0.22)"/>
            <text x="46" y="103" text-anchor="middle" fill="#d4d7dc" font-size="12" font-weight="500">1</text>
            <text x="46" y="128" text-anchor="middle" fill="#f1f3f5" font-size="12">Front</text>
            <rect x="102" y="88" width="24" height="22" rx="6" fill="#232528" stroke="rgba(255,255,255,0.22)"/>
            <text x="114" y="103" text-anchor="middle" fill="#d4d7dc" font-size="12" font-weight="500">3</text>
            <text x="114" y="128" text-anchor="middle" fill="#f1f3f5" font-size="12">Right</text>
          </svg>
        </div>
        <div class="sc-views-foot">
          <div class="sc-views-foot-item"><span>Fit</span><span class="v-key">F</span></div>
          <div class="sc-views-foot-item"><span>Reset view</span><span class="v-key">0</span></div>
        </div>
      `;

      layout.append(leftCol, viewsCard);
      modal.appendChild(layout);
    }

    settingsBackdropEl.replaceChildren(modal);
  };

  settingsBackdropEl.addEventListener('click', () => {
    s.settingsOpen = false;
    renderSettingsModal();
  });

  /* ── Render Floating Toolbar Pill + Active Popout ── */
  const render = () => {
    destroyPopCube();
    container.replaceChildren();

    hidePartTooltip();
    const bar = document.createElement('div');
    bar.className = 'v-bar';

    const partsData = getPartsData?.();
    const hiddenCount = partsData?.hiddenParts?.size ?? 0;
    if (hiddenCount > 0) {
      const hiddenBtn = document.createElement('button');
      hiddenBtn.type = 'button';
      hiddenBtn.dataset.tool = 'hidden';
      hiddenBtn.className = `v-hidden-pill${s.openTool === 'hidden' ? ' is-open' : ''}`;
      hiddenBtn.title = `${hiddenCount} hidden part${hiddenCount === 1 ? '' : 's'}`;
      hiddenBtn.innerHTML = `${ICONS.eyeOff}<span>${hiddenCount} hidden</span>${ICONS.chevronDown}`;
      hiddenBtn.addEventListener('click', () => toggleTool('hidden'));
      bar.appendChild(hiddenBtn);
    }

    if (isModified() || hiddenCount > 0) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'v-reset';
      resetBtn.title = 'Reset view, explode, section, and display (0)';
      resetBtn.innerHTML = `<span>Reset</span>${ICONS.chevronDown}`;
      resetBtn.addEventListener('click', () => {
        onShowAllParts?.();
        resetAll();
      });
      bar.appendChild(resetBtn);
    }

    const toolDefs = [
      {
        id: 'views',
        title: 'Views & ViewCube',
        icon: ICONS.views,
        on: false,
      },
      {
        id: 'explode',
        title: 'Explode (Shift+E)',
        icon: s.explode > 0 ? ICONS.explodeOn : ICONS.explodeOff,
        on: s.explode > 0,
      },
      {
        id: 'section',
        title: 'Section (X)',
        icon: ICONS.section,
        on: s.section.active,
      },
      {
        id: 'display',
        title: 'Display & Transparent (Shift+T)',
        icon: s.style.translucent ? ICONS.displayXray : ICONS.displaySolid,
        on: s.style.translucent,
      },
    ];

    for (const t of toolDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.tool = t.id;
      btn.className = `v-tool${t.on ? ' is-on' : ''}${s.openTool === t.id ? ' is-open' : ''}`;
      btn.title = t.title;
      btn.setAttribute('aria-label', t.title);
      btn.innerHTML = t.icon;
      btn.addEventListener('click', () => toggleTool(t.id as ViewBarTool));
      bar.appendChild(btn);
    }

    const sep = document.createElement('span');
    sep.className = 'v-bar-sep';
    bar.appendChild(sep);

    const partsBtn = document.createElement('button');
    partsBtn.type = 'button';
    partsBtn.dataset.tool = 'parts';
    partsBtn.className = `v-parts-btn${s.openTool === 'parts' ? ' is-open' : ''}`;
    partsBtn.title = 'Parts (P)';
    partsBtn.innerHTML = `<span>Parts</span>`;
    partsBtn.addEventListener('click', () => toggleTool('parts'));
    bar.appendChild(partsBtn);

    container.appendChild(bar);

    if (s.openTool === 'hidden') container.appendChild(renderHiddenPopout());
    else if (s.openTool === 'views') container.appendChild(renderViewsPopout());
    else if (s.openTool === 'explode') container.appendChild(renderExplodePopout());
    else if (s.openTool === 'section') container.appendChild(renderSectionPopout());
    else if (s.openTool === 'display') container.appendChild(renderDisplayPopout());
    else if (s.openTool === 'parts') container.appendChild(renderPartsPopout());

    syncKeptCube();
  };

  // Close popout on outside click
  const onDocPointerDown = (ev: PointerEvent) => {
    if (!s.openTool) return;
    const target = ev.target as Node | null;
    if (target && container.contains(target)) return;
    if (s.section.dragging && target && dragOverlayEl.contains(target)) return;
    s.openTool = null;
    stopSectionDrag();
    render();
  };
  document.addEventListener('pointerdown', onDocPointerDown);

  // Keyboard shortcuts matching Settings -> Shortcuts
  const onKeyDown = (ev: KeyboardEvent) => {
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (ev.key === 'Escape') {
      if (s.settingsOpen) {
        s.settingsOpen = false;
        renderSettingsModal();
        return;
      }
      if (s.section.dragging) {
        stopSectionDrag();
        render();
        return;
      }
      if (s.openTool) {
        s.openTool = null;
        render();
      }
      return;
    }

    const key = ev.key.toLowerCase();
    if (key === '1') viewport.turnTo([1, 0, 0]);
    else if (key === '2') viewport.turnTo([0, -0.001, 1]);
    else if (key === '3') viewport.turnTo([0, -1, 0]);
    else if (key === '4') {
      resetCameraToHome();
      render();
    } else if (key === '0') resetAll();
    else if (key === 'f') viewport.fitCurrentView();
    else if (ev.shiftKey && key === 't') toggleTranslucent();
    else if (ev.shiftKey && key === 'e') {
      if (s.explode > 0) {
        s.explode = 0;
        viewport.setExplode(0);
      } else {
        s.explode = 0.75;
        viewport.setExplode(0.75);
        s.openTool = 'explode';
      }
      render();
    } else if (key === 'x') {
      s.section.active = !s.section.active;
      applySection();
      if (s.section.active) s.openTool = 'section';
      render();
    } else if (key === 'p') {
      toggleTool('parts');
    } else if (key === ',') {
      s.openTool = null;
      s.settingsOpen = !s.settingsOpen;
      render();
      renderSettingsModal();
    } else if (key === 'h') {
      const sel = getPartsData?.()?.selectedPartId;
      if (sel) {
        onTogglePartVisibility?.(sel);
        render();
      }
    } else if (key === 'i') {
      const sel = getPartsData?.()?.selectedPartId;
      if (sel) {
        onIsolatePart?.(sel);
        render();
      }
    } else if (key === 'z') {
      const sel = getPartsData?.()?.selectedPartId;
      if (sel) onFocusPart?.(sel);
    } else if (key === 'a') {
      onShowAllParts?.();
      render();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  // Apply saved initial prefs
  viewport.setFloorGridStepMm?.(s.floorGridStepMm === 0 ? null : s.floorGridStepMm);
  viewport.setControlPreset?.(s.controlPreset);

  render();

  return {
    render,
    openContextMenu,
    closeContextMenu,
    getUnits() {
      return s.units;
    },
    onModelLoaded() {
      closeContextMenu();
      hidePartTooltip();
      s.renamingPartId = null;
      s.explode = 0;
      if (viewport.sectionPlane) viewport.setAxisSection(null);
      s.section.active = false;
      s.section.offset = 0.5;
      s.section.flipped = false;
      s.cameraMoved = false;
      s.previewSolid = null;
      s.previewXray = null;
      stopSectionDrag();
      viewport.setFloorGridStepMm?.(s.floorGridStepMm === 0 ? null : s.floorGridStepMm);
      if (s.upAxis === 'Y') viewport.setUpAxis?.('Y');
      requestAnimationFrame(() => captureDisplayThumbnails());
      render();
    },
    destroy() {
      destroyPopCube();
      if (keptCube) keptCube.destroy();
      document.removeEventListener('pointerdown', onDocPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    },
  };
}
