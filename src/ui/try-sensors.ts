/** Illustrative surfaces, not calibrated material data. Emissivity (thermal),
 * visible diffuse reflectance and effective acoustic absorption are fractions
 * in separate bands. Impedance is longitudinal acoustic Z in MRayl. rfLoss is
 * dB per obstacle crossing near 2.4 GHz, not per metre. Use rfWater instead
 * for bulk water. Finish, thickness, frequency and structure can dominate. */
export const surfaces: Record<string,{
  emissivity:number; reflectance:number; absorption:number; impedance:number; rfLoss:number;
}> = {
  wood:     {emissivity:0.90, reflectance:0.35, absorption:0.10, impedance:3.3,  rfLoss:4},
  steel:    {emissivity:0.20, reflectance:0.25, absorption:0.01, impedance:46,   rfLoss:40},
  concrete: {emissivity:0.94, reflectance:0.30, absorption:0.03, impedance:8,    rfLoss:15},
  rock:     {emissivity:0.93, reflectance:0.20, absorption:0.05, impedance:15,   rfLoss:20},
  fabric:   {emissivity:0.96, reflectance:0.45, absorption:0.65, impedance:0.15, rfLoss:1},
  plaster:  {emissivity:0.91, reflectance:0.75, absorption:0.05, impedance:2.5,  rfLoss:3},
  foliage:  {emissivity:0.98, reflectance:0.12, absorption:0.50, impedance:1.6,  rfLoss:3},
  glass:    {emissivity:0.84, reflectance:0.04, absorption:0.03, impedance:13,   rfLoss:2},
  plastic:  {emissivity:0.92, reflectance:0.50, absorption:0.08, impedance:2.4,  rfLoss:2},
  water:    {emissivity:0.96, reflectance:0.02, absorption:0.01, impedance:1.48, rfLoss:0},
  asphalt:  {emissivity:0.95, reflectance:0.08, absorption:0.07, impedance:5,    rfLoss:12},
};

type Input = {
  surface:typeof surfaces[string]; range:number; cosine:number; ambient:number;
  temperature:number; lux:number; depth:number; salt:boolean; visibility:number;
  rfDistance:number; rfWater:number; rfLoss:number; mhz:number;
};

// Approximate bulk water loss (dB/m): single Debye dielectric at ~20 C
// plus ionic conductivity (0.01 fresh, 4 sea S/m). Plane wave; no interface
// reflection, antenna detuning, refraction or temperature corrections.
function waterLoss(mhz:number, salt:boolean) {
  const omega = 2*Math.PI*mhz*1e6;
  const x = omega*9e-12;
  const dispersion = (80-5)/(1+x*x);
  const real = 5+dispersion;
  const loss = x*dispersion + (salt ? 4 : 0.01)/(omega*8.854e-12);
  const extinction = loss/Math.sqrt(2*(Math.hypot(real,loss)+real));
  return 20*Math.LOG10E * omega/299792458 * extinction;
}

/** First target at range (m) in the sensor medium. Ambient and target
 * temperature in C. Positive depth (m) selects water; salt assumes 35 ppt.
 * Intended for ordinary weather and shallow water (~0–30 C), not instrument
 * calibration. All channels are idealized, without noise or detection limits. */
export function sense(i:Input):{
  thermal:number|null; luminance:number; echoMs:number; echoDb:number;
  pressureKpa:number; rssi:number|null; speed:number;
} {
  const s = i.surface, t = i.ambient, underwater = i.depth>0;
  const range = Math.max(0,i.range);
  const cosine = Math.max(0,Math.min(1,i.cosine));
  // Apparent blackbody C from opaque greybody emission + reflected ambient
  // (broadband Stefan–Boltzmann; transparent air, no usable LWIR in water).
  const thermal = underwater ? null :
    (s.emissivity*(i.temperature+273.15)**4 + (1-s.emissivity)*(t+273.15)**4)**0.25 - 273.15;
  // Lambertian cd/m² from lux already incident on the surface. Visibility
  // in m to 2% contrast; direct component only (no veiling light). Viewing
  // cosine doesn't change Lambertian radiance, only projected target area.
  const transmission = range===0 ? 1 : i.visibility>0 ? 0.02**(range/i.visibility) : 0;
  const luminance = Math.max(0,i.lux)*s.reflectance/Math.PI * transmission;

  // Absolute kPa, standard atmosphere + hydrostatic head. Sound speed m/s:
  // dry ideal gas or simplified Medwin equation (depth in m, salinity ppt).
  const density = i.salt ? 1025 : 1000;
  const pressureKpa = 101.325 + density*9.80665*Math.max(0,i.depth)/1000;
  const speed = underwater ? 1449.2 + 4.6*t - 0.055*t*t + 0.00029*t**3
    + (1.34-0.01*t)*(i.salt ? 0 : -35) + 0.016*i.depth : 331.3*Math.sqrt(1+t/273.15);
  const echoMs = 2000*range/speed;
  // Relative echo energy in dB vs perfect small reflector at 1 m. Normal
  // impedance mismatch, extra surface loss, projected-area cosine, two-way
  // spherical spreading. No multipath or bulk loss; 1 m near clamp, -160 floor.
  const z = (underwater ? density : 1.225)*speed/1e6;
  const reflection = (s.impedance-z)/(s.impedance+z);
  const energy = reflection**2*(1-s.absorption)*cosine / Math.max(1,range)**4;
  const echoDb = 10*Math.log10(Math.max(1e-16,energy));

  // 0 dBm isotropic spawn beacon. Friis over total distance (m) with
  // additional submerged segment loss (m) and summed obstacle loss (dB).
  // Clamp near-field gain to unity; null for invalid carrier (MHz). Even
  // extremely weak dBm values are predicted power, not a working link.
  const distance = Math.max(0,i.rfDistance);
  const submerged = Math.max(0,Math.min(distance,i.rfWater));
  const rssi = i.mhz>0 && Number.isFinite(i.mhz) ? 0
    - 20*Math.log10(Math.max(1,4*Math.PI*distance*i.mhz/299.792458))
    - submerged*waterLoss(i.mhz,i.salt) - Math.max(0,i.rfLoss) : null;
  return {thermal,luminance,echoMs,echoDb,pressureKpa,rssi,speed};
}
