// Illustrative controls, not a flight solver or a prediction for a particular model.
// SI units; world +Y up, local -Z forward, +X right. Rotate YXZ (yaw, pitch,
// roll); positive yaw turns left, positive pitch raises the nose. Angles in rad.
export type Pose = {
  x:number; y:number; z:number;
  yaw:number; pitch:number; roll:number;
  vx:number; vy:number; vz:number;
};
type Input = {forward:number; turn:number; lift:number; side:number};

export const profiles: Record<string,string> = {
  humanoid: 'Humanoid', quadruped: 'Quadruped', uav: 'Multirotor UAV',
  plane: 'Fixed-wing plane', helicopter: 'Helicopter', arm: 'Robot arm',
  boat: 'Boat', sub: 'Submarine', device: 'Device', fit: 'Fit check',
};

export function initial():Pose {
  return {x:0, y:0, z:0, yaw:0, pitch:0, roll:0, vx:0, vy:0, vz:0};
}

const g = 9.80665, tick = 1/120;
const limit = (x:number, max=1) => Math.max(-max, Math.min(max, x));
const follow = (x:number, target:number, rate:number, dt:number) =>
  x + (target-x) * -Math.expm1(-rate*dt);

/** Call once per 1/120 s tick. Commands in [-1,1]: forward, turn left,
 * lift up, strafe right. Wind is air velocity toward world +X in m/s.
 * Walkers ignore lift; placement modes translate the whole model, not joints.
 * Rotors hold altitude on release but drift in wind (no GPS). Plane: hold
 * forward for runway speed and lift to rotate; release for cruise, lower
 * lift to descend and hold reverse to cut power and brake. Side = slip.
 * Waterline = equilibrium base Y in meters (draft already accounted for);
 * current is m/s toward +X. Boat ignores lift. Sub: hold down to dive,
 * release for passive ascent or hold up for powered surfacing. Side uses
 * lateral thrusters. No waves, depth hold or hull-specific hydrodynamics.
 * Only flat ground is modeled; no bounds, damage, terrain or collisions.
 */
export function step(p:Pose, profile:string, input:Input, dt:number, wind:number,
                     waterline:number=0, current:number=0):void {
  if (!(dt > 0 && Number.isFinite(dt))) return;
  const forward = limit(input.forward), turn = limit(input.turn);
  const lift = limit(input.lift), side = limit(input.side);
  // Also accept batches of ticks, with a shorter last interval if needed.
  const n = Math.ceil(dt/tick);
  for (let i=0; i<n; i++) {
    const h = Math.min(tick, dt-i*tick);
    const grounded = p.y <= 0;
    let pitch = 0, roll = 0, response = 6;
    if (profile === 'boat' || profile === 'sub') {
      const sub = profile === 'sub';
      const depth = waterline-p.y;
      // Spring near the surface; once submerged, displaced volume saturates.
      // Positive thrust fades at the surface so the sub cannot climb into air.
      const buoyancy = Math.min(sub ? 0.75 : 5, depth*(sub ? 5 : 10));
      const thrust = sub ? 3*lift*(lift>0 ? limit(Math.max(0,depth)*2) : 1) : 0;
      p.vy += Math.max(-g, buoyancy+thrust-(sub ? 2.4 : 3.8)*p.vy)*h;

      // Surface windage fades over the first meter of submersion. Resolve
      // motion relative to drift: more drag across the hull than along it.
      const exposure = Math.max(0,1-Math.max(0,depth));
      const drift = current + wind*exposure*(sub ? 0.015 : 0.04);
      const flow = Math.hypot(p.vx-drift,p.vz);
      const yawRate = turn*(0.2 + (sub ? 0.45 : 0.8)*limit(flow/2));
      p.yaw += yawRate*h;
      const s = Math.sin(p.yaw), c = Math.cos(p.yaw);
      const surge = -(p.vx-drift)*s-p.vz*c, sway = (p.vx-drift)*c-p.vz*s;
      const f = follow(surge,forward*(sub ? 3 : 6),0.65,h);
      const r = follow(sway,side*(sub ? 0.8 : 0.5),2.4,h);
      p.vx = drift + r*c - f*s;
      p.vz = -r*s - f*c;
      pitch = sub ? limit(p.vy)*0.18 : limit(f/6)*0.06;
      roll = -limit(f*yawRate/6)*0.18;
      response = 2.5;
    } else if (profile === 'plane') {
      // Project relative air velocity onto the nose. Wheels reject lateral
      // drift; in flight a coordinated bank curves the airspeed vector.
      const drift = grounded ? 0 : wind;
      const speed = Math.max(0, -(p.vx-drift)*Math.sin(p.yaw) - p.vz*Math.cos(p.yaw));
      const target = grounded ? 22*Math.max(0,forward) : 14 + (forward<0 ? 10 : 8)*forward;
      const v = speed + limit(target-speed, (grounded && forward<0 ? 7 : 3.5)*h);
      const authority = Math.max(0, Math.min(1,(v-8)/4));
      roll = grounded ? 0 : turn*authority*0.58;
      const yawRate = grounded ? turn*Math.min(v*0.28, 0.85) : g*Math.tan(p.roll)/Math.max(8,v);
      p.yaw += yawRate*h;
      const slip = grounded ? 0 : side*authority*1.4;
      p.vx = drift - v*Math.sin(p.yaw) + slip*Math.cos(p.yaw);
      p.vz = -v*Math.cos(p.yaw) - slip*Math.sin(p.yaw);
      // Below flying speed the altitude controller loses authority. A
      // stationary aircraft cannot rise, even with full up command.
      const climb = lift*4*authority - 5*(1-authority);
      p.vy = follow(p.vy, climb, 2, h);
      pitch = grounded ? Math.max(0,lift)*authority*0.18 : Math.atan2(p.vy,Math.max(10,v));
      response = 3;
    } else {
      const rotor = profile === 'uav' || profile === 'helicopter';
      const walking = profile === 'humanoid' || profile === 'quadruped';
      // Forward, lateral, climb and yaw speed limits; velocity response /s.
      const [speed, strafe, vertical, yawRate, rate] =
        profile === 'humanoid' ? [1.65, 0.85, 0, 2.1, 5] :
        profile === 'quadruped' ? [3.2, 1.6, 0, 2.8, 7] :
        profile === 'uav' ? [8, 7, 3, 2.2, 1.9] :
        profile === 'helicopter' ? [15, 6, 4, 1.1, 0.8] :
        profile === 'arm' ? [0.25, 0.25, 0.2, 0.65, 10] :
        profile === 'device' ? [0.4, 0.4, 0.4, 1, 12] : [0.1, 0.1, 0.1, 0.5, 16];
      const parked = rotor && grounded && lift<=0;
      if (!parked) p.yaw += turn*yawRate*h;
      const s = Math.sin(p.yaw), c = Math.cos(p.yaw);
      const scale = Math.max(1,Math.hypot(forward,side));
      const f = forward*speed/scale, r = side*strafe/scale;
      const ax = (r*c-f*s+(rotor ? wind : 0)-p.vx)*rate;
      const az = (-f*c-r*s-p.vz)*rate;
      const gain = rotor ? Math.min(1,6/Math.max(6,Math.hypot(ax,az))) : 1;
      p.vx = parked ? 0 : p.vx + gain*ax*h;
      p.vz = parked ? 0 : p.vz + gain*az*h;
      p.vy = walking ? p.vy-g*h : follow(p.vy, vertical*lift, rotor ? rate*2 : rate, h);
      if (rotor && !parked) {
        pitch = Math.atan2(gain*(ax*s+az*c),g);
        roll = -Math.atan2(gain*(ax*c-az*s),g);
        response = rate*4;
      }
    }
    p.pitch = follow(p.pitch,pitch,response,h);
    p.roll = follow(p.roll,roll,response,h);
    p.x += p.vx*h;
    p.z += p.vz*h;
    p.y += p.vy*h;
    if (p.y <= 0) {
      p.y = 0;
      p.vy = Math.max(0,p.vy);
    }
  }
}

/** Snapshot prev before stepping. Ideal sensor at the pose origin, XYZ
 * specific force (m/s²; level rest reads +g on Y) and gyro (rad/s).
 * Finite differences, no filtering: instantaneous contacts can spike.
 */
export function imu(prev:Pose, p:Pose, dt:number):{accel:number[]; gyro:number[]} {
  const inv = dt>0 ? 1/dt : 0;
  const x = (p.vx-prev.vx)*inv, y = (p.vy-prev.vy)*inv+g, z = (p.vz-prev.vz)*inv;
  const sy = Math.sin(p.yaw), cy = Math.cos(p.yaw);
  const sp = Math.sin(p.pitch), cp = Math.cos(p.pitch);
  const sr = Math.sin(p.roll), cr = Math.cos(p.roll);
  // Inverse YXZ rotation: unyaw, unpitch, then unroll.
  const right = cy*x-sy*z, back = sy*x+cy*z, up = cp*y+sp*back;
  const rate = (angle:number) => Math.atan2(Math.sin(angle),Math.cos(angle))*inv;
  const yaw = rate(p.yaw-prev.yaw), pitch = rate(p.pitch-prev.pitch), roll = rate(p.roll-prev.roll);
  return {
    accel: [cr*right+sr*up, cr*up-sr*right, cp*back-sp*y],
    gyro: [cr*pitch+sr*cp*yaw, cr*cp*yaw-sr*pitch, roll-sp*yaw],
  };
}
