import type {BuildPart, Vec} from './build-plan.js';

type Printer = {
  name: string; slicer: string; bed?: Vec; corner?: [number, number]; setup: string; transfer: string;
};

// Printable XYZ in mm, not physical sheet size. Bambu Studio BBL 0.4 mm
// profiles inherit fdm_bbl_3dp_001_common (P1/X1 default to 250 mm Z).
// Prusa and Creality dimensions follow the stock OrcaSlicer 0.4 mm profiles.
const bambu = {slicer: 'Bambu Studio', transfer: 'Slice plate, check Preview, then choose Print plate and confirm the target device.'};
const prusa = {slicer: 'PrusaSlicer', transfer: 'Slice now, inspect Preview, then export to USB or send with Prusa Connect.'};
export const printers: Printer[] = [
  {...bambu, name:'Bambu Lab P2S', bed:[256,256,256], setup:'Select P2S, the installed nozzle and plate. Match the filament to the external spool or AMS slot.'},
  {...bambu, name:'Bambu Lab A1', bed:[256,256,256], setup:'Choose A1, not A1 mini. Match the plate and spool or AMS lite slot.'},
  {...bambu, name:'Bambu Lab A1 mini', bed:[180,180,180], setup:'Choose A1 mini and its 180 mm plate. Check the skirt and purge line after arranging.'},
  {...bambu, name:'Bambu Lab P1', bed:[256,256,250], corner:[18,28], setup:'Choose P1P or P1S. Keep the front-left cutter zone clear and check the 250 mm default height limit.'},
  {...bambu, name:'Bambu Lab X1', bed:[256,256,250], corner:[18,28], setup:'Choose the matching X1 profile. Keep the cutter zone clear and check calibration lines in Preview.'},
  {...prusa, name:'Prusa MK4', bed:[250,210,220], setup:'Choose Original Prusa MK4 and the installed Nextruder nozzle. Match the sheet to your filament.'},
  {...prusa, name:'Prusa CORE One', bed:[250,220,270], setup:'Choose CORE One and the installed nozzle. Check the chamber and ventilation guidance for your filament.'},
  {name:'Creality Ender-3', bed:[220,220,250], slicer:'Cura', setup:'Choose the original Ender-3 profile. Keep the nozzle path and skirt clear of bed clips.', transfer:'Slice and review Preview, then save the G-code to a microSD card for the Ender-3.'},
  {name:'Creality K1', bed:[220,220,250], slicer:'Creality Print', setup:'Choose K1, not K1 Max. Match the nozzle, plate and filament profile.', transfer:'Slice and review Preview, then send over LAN or export the G-code to a USB drive.'},
  {name:'Other', slicer:'your printer’s slicer', setup:'Choose the exact printer and nozzle profile. Compare the dimensions below with its printable area.', transfer:'Check the sliced preview, then use the transfer method in your printer’s manual.'},
];

export function dimensions(part: BuildPart, mm: number): Vec {
  // Scene is Y-up, exported print files are Z-up.
  const [x,y,z] = part.size;
  return [x*mm,z*mm,y*mm];
}

export function fit(size: Vec, printer: Printer) {
  if (!printer.bed || size.some(n => !Number.isFinite(n) || n <= 0)) return 'unknown';
  const [width,depth,height] = printer.bed;
  const [cx,cy] = printer.corner ?? [0,0];
  const [x,y,z] = size;
  const eps = 1e-5;
  if (z > height + eps) return 'height';
  const inside = (a: number, b: number) => a <= width + eps && b <= depth + eps &&
    (a + cx <= width + eps || b + cy <= depth + eps);
  return inside(x,y) ? 'fits' : inside(y,x) ? 'rotate' : 'oversize';
}

// Mirror the 5 mm spacing in build-formats' side-by-side plate layout.
export function plateSize(parts: BuildPart[], mm: number): Vec {
  let width = -5, depth = 0, height = 0;
  for (const part of parts) {
    const [x,y,z] = dimensions(part, mm);
    width += (x + 5) * part.quantity;
    depth = Math.max(depth, y);
    height = Math.max(height, z);
  }
  return [width,depth,height];
}
