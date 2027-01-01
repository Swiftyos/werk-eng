import type {Pose} from './try-motion.ts';

// Unvalidated, assisted point-mass preview. Not aircraft-specific performance.
// SI: kg, maximum total thrust N, reference area m² (wing or rotorcraft
// drag reference), span m, Coulomb coefficient, kg/m³, dimensionless CD
// (plane: zero-lift), thrust time constant s. No prop maps, rotor inflow,
// ground effect, inertia tensor, damage, gusts or measured aero derivatives.
type Config = {mass:number; thrust:number; area:number; span:number;
  friction:number; density:number; drag:number; lag:number};
type Input = {forward:number; turn:number; side:number; lift:number};
const g = 9.80665, stallAngle = Math.PI/12;
const clamp = (v:number, max=1) => Math.max(-max, Math.min(max,v));
const unit = (v:number) => Math.max(0,clamp(v));
const approach = (v:number, target:number, rate:number, dt:number) =>
  v + (target-v)*-Math.expm1(-rate*dt);

export function flightState() {
  return {thrust:0, airspeed:0, stalled:false, yawRate:0, pitchRate:0, rollRate:0};
}

/** One 120 Hz tick. Y up, yaw left, pitch up, roll left; wind toward +X.
 * W/S throttle/brake or cyclic, A/D turn, E/Q right/left slip, R/F climb.
 * Reset the state with the pose. Controllers command rates, not position. */
export function flight(p:Pose, state:ReturnType<typeof flightState>, profile:string,
                       input:Input, dt:number, wind:number, config:Config):void {
  if (!(dt>0 && Number.isFinite(dt))) return;
  const plane = profile==='plane', heli = profile==='helicopter', ground = p.y<=0;
  const forward = clamp(input.forward), turn = clamp(input.turn);
  const side = clamp(input.side), lift = clamp(input.lift);
  const m = Math.max(0.001,config.mass), maxT = Math.max(0,config.thrust);
  const rhoS = Math.max(0,config.density)*Math.max(0,config.area);
  const cd = Math.max(0,config.drag);
  const s = Math.sin(p.yaw), c = Math.cos(p.yaw);
  // Heading frame: forward, right, up. Resolve forces here before rotating
  // back to world; heading changes alone must never rotate momentum.
  const u = -(p.vx-wind)*s-p.vz*c, v = (p.vx-wind)*c-p.vz*s;
  const speed = Math.hypot(u,v,p.vy);
  let pitch = 0, roll = 0, yawRate = 0, demand = 0;
  let axial = 0, lateral = 0, vertical = 0, drag = cd;
  state.stalled = false;
  if (plane) {
    // Quasi-steady finite-wing polar. Ignore reverse flow for lift. Wing
    // lift is perpendicular to the longitudinal air path; bank projects
    // part of it sideways. Empirical stall softening beyond ±15 degrees.
    const ar = Math.max(0.5,config.span**2/Math.max(1e-6,config.area));
    const k = 1/(Math.PI*0.8*ar), slope = 2*Math.PI/(1+2*Math.PI*k);
    const path = Math.hypot(Math.max(0,u),p.vy);
    const gamma = Math.atan2(p.vy,Math.max(0.001,u));
    const alpha = clamp(p.pitch-gamma,Math.PI/2);
    const excess = Math.max(0,Math.abs(alpha)-stallAngle);
    state.stalled = !ground && path>0.1 && excess>0;
    const cl = slope*clamp(alpha,stallAngle)/(1+8*excess);
    drag += k*cl*cl + 0.9*Math.sin(excess)**2;
    const qS = 0.5*rhoS*Math.max(0,u)*path;
    const authority = unit(qS*slope*stallAngle/(m*g));
    const slip = ground ? 0 : 0.15*side*authority;
    const bank = p.roll-slip;
    const normal = qS*cl;
    axial = -normal*Math.cos(bank)*Math.sin(gamma);
    vertical = normal*Math.cos(bank)*Math.cos(gamma);
    lateral = -normal*Math.sin(bank);
    const runway = -p.vx*s-p.vz*c;
    yawRate = ground ? turn*clamp(runway*0.24,0.85) :
      clamp(normal*Math.sin(p.roll)/(m*Math.max(3,u)) - 1.8*authority*v/Math.max(1,speed),1.1);
    roll = ground ? 0 : 0.58*turn*authority;
    // Assisted climb: trim CL for weight plus vertical speed error. At low
    // dynamic pressure limit elevator authority; no takeoff without rotation.
    const accel = clamp((4*lift-p.vy)*1.6,6);
    const trim = (m*(g+accel)-state.thrust*Math.sin(p.pitch))/
      Math.max(0.001,qS*slope*Math.cos(bank));
    pitch = ground ? 0.22*unit(lift)*authority :
      clamp(gamma+clamp(trim,stallAngle+0.055*unit(lift)),0.55)*authority;
    // Neutral throttle seeks economical cruise above the estimated stall speed.
    const cruise = clamp(1.45*Math.sqrt(2*m*g/Math.max(0.001,rhoS*slope*stallAngle)),80);
    const hold = ground ? 0 : Math.max(0,0.5*rhoS*speed**2*drag + m*(cruise-u));
    demand = forward>0 ? hold+(maxT-hold)*forward : hold*(1+forward);
  } else if (!ground || lift>0) {
    // Air-relative velocity assist (no GPS). Cyclic tilt and collective
    // share a finite thrust budget. Helicopter responds more slowly.
    const gain = heli ? 0.85 : 1.65;
    const ax = (forward*(heli ? 15 : 8)-u)*gain;
    const az = (side*(heli ? 6 : 7)-v)*gain;
    const scale = Math.max(1,Math.hypot(ax,az)/6);
    pitch = -Math.atan2(ax/scale,g);
    roll = -Math.atan2(az/scale,Math.hypot(g,ax/scale));
    yawRate = turn*(heli ? 1.1 : 2.2);
    const up = g+clamp(((heli ? 4 : 3)*lift-p.vy)*(heli ? 2 : 3),7);
    demand = m*up/Math.max(0.5,Math.cos(p.pitch)*Math.cos(p.roll));
  }
  const response = plane ? 9 : heli ? 6 : 13;
  state.pitchRate = approach(state.pitchRate,clamp((pitch-p.pitch)*response/2,plane ? 0.85 : 2),response,dt);
  state.rollRate = approach(state.rollRate,clamp((roll-p.roll)*response/2,plane ? 1.4 : 2),response,dt);
  state.yawRate = approach(state.yawRate,yawRate,response,dt);
  p.pitch += state.pitchRate*dt;
  p.roll += state.rollRate*dt;
  p.yaw += state.yawRate*dt;
  const target = Math.min(maxT,Math.max(0,demand));
  state.thrust = config.lag>0 ? Math.min(maxT,approach(state.thrust,target,1/config.lag,dt)) : target;
  // Integrate aerodynamic velocity first. Project the banked lift off
  // the flow (including slip), then normalize to avoid Euler energy gain
  // in tight turns. Implicit side drag also handles light wing loadings.
  const along = speed>1e-12 ? (axial*u+lateral*v+vertical*p.vy)/speed**2 : 0;
  let f = u+(axial-along*u)*dt/m;
  let r = v+(lateral-along*v)*dt/m;
  const up = p.vy+(vertical-along*p.vy)*dt/m;
  const pressureStep = 0.5*rhoS*speed*dt/m;
  const decay = speed>0 ? speed/Math.hypot(f,r,up)/(1+drag*pressureStep) : 1;
  f = f*decay-wind*s;
  r = r*decay/(1+(plane ? 0.65 : 0)*pressureStep)+wind*c;
  p.vy = up*decay-g*dt;
  const t = state.thrust*dt/m;
  if (plane) {
    f += t*Math.cos(p.pitch);
    p.vy += t*Math.sin(p.pitch);
  } else {
    f -= t*Math.sin(p.pitch)*Math.cos(p.roll);
    r -= t*Math.sin(p.roll);
    p.vy += t*Math.cos(p.pitch)*Math.cos(p.roll);
  }
  p.y += p.vy*dt;
  if (p.y<=0) {
    // Inelastic support impulse; one friction budget shared by lateral
    // tire grip and rolling resistance (full wheel braking on S), or skids.
    const budget = Math.max(0,config.friction)*Math.max(0,-p.vy);
    const dr = clamp(r,budget);
    const brake = plane ? 0.04+0.96*unit(-forward) : 1;
    if (plane) {
      r -= dr;
      f -= clamp(f,brake*Math.sqrt(Math.max(0,budget**2-dr**2)));
    } else {
      const keep = 1-unit(budget/Math.max(1e-12,Math.hypot(f,r)));
      f *= keep;
      r *= keep;
    }
    p.y = 0;
    p.vy = Math.max(0,p.vy);
  }
  if (r===0 && f===0) {
    p.vx = p.vz = 0;
  } else {
    p.vx = r*c-f*s;
    p.vz = -r*s-f*c;
  }
  p.x += p.vx*dt;
  p.z += p.vz*dt;
  state.airspeed = Math.hypot(p.vx-wind,p.vy,p.vz);
}
