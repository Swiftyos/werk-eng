import test from 'node:test';
import assert from 'node:assert/strict';
import {initial} from '../../src/ui/try-motion.ts';
import {flight, flightState} from '../../src/ui/try-flight.ts';

const dt = 1/120, g = 9.80665;
function rig(profile, overrides={}, start={}) {
  const p = {...initial(), ...start}, state = flightState();
  const config = {mass:2, thrust:profile==='plane'?10:40, area:0.4, span:1.6,
    friction:0.6, density:1.225, drag:profile==='plane'?0.04:0.3, lag:0.18, ...overrides};
  function run(seconds, commands={}, wind=0, h=dt) {
    const input = {forward:0, turn:0, side:0, lift:0, ...commands};
    for (let i=0; i<Math.round(seconds/h); i++) flight(p,state,profile,input,h,wind,config);
    assert.equal(state.airspeed,Math.hypot(p.vx-wind,p.vy,p.vz));
  }
  return {p,state,run};
}

test('thrust time constant, force balance and payload limit', () => {
  const {p,state,run} = rig('uav',{thrust:15, lag:0.25});
  run(0.25,{lift:1});
  assert.ok(Math.abs(state.thrust-15*(1-Math.exp(-1)))<1e-10);
  run(5,{lift:1});
  assert.equal(p.y,0);
  const light = rig('uav',{mass:1,thrust:15,lag:0});
  light.run(dt,{lift:1});
  assert.ok(Math.abs(light.p.vy-(15-g)*dt)<1e-12);
});

for (const profile of ['uav','helicopter']) {
  test(`${profile} lifts, trims in wind, responds to cyclic and yaw, then lands`, () => {
    const {p,state,run} = rig(profile);
    run(1,{forward:1},2);
    assert.deepEqual(p,initial());
    run(1.5,{lift:1});
    run(7,{},2);
    assert.ok(p.y>2 && Math.abs(p.vy)<0.01 && p.x>8);
    assert.ok(Math.abs(state.thrust-2*g)<0.05);
    run(0.5,{forward:1,side:1,turn:1},2);
    assert.ok(p.pitch<0 && p.roll<0 && p.yaw>0 && p.vz<0 && p.vx>2);
    assert.ok(state.yawRate<=(profile==='uav'?2.2:1.1));
    run(5,{lift:-1});
    assert.equal(p.y,0);
    assert.equal(p.vy,0);
  });
}

test('air-relative quadratic drag, gravity and Coulomb skid friction', () => {
  const a = rig('uav',{thrust:0, density:1, area:2, drag:1},{y:30,vx:8});
  a.run(dt,{},2);
  assert.ok(Math.abs(a.p.vx-(2+6/(1+3*dt)))<1e-12);
  assert.equal(a.p.vy,-g*dt);
  const b = rig('helicopter',{friction:0.5,drag:0},{vx:3,vz:4});
  b.run(0.5);
  assert.ok(Math.abs(b.state.airspeed-(5-g/4))<1e-10);
  b.run(2);
  assert.equal(b.state.airspeed,0);
});

test('plane needs a runway, trims, banks left and brakes to rest', () => {
  const {p,run} = rig('plane');
  run(2,{lift:1});
  assert.equal(p.y,0);
  run(2,{forward:1,lift:1});
  assert.ok(p.y===0 && p.z<0);
  run(4,{forward:1,lift:1});
  assert.ok(p.y>5);
  run(2);
  run(2,{turn:1});
  assert.ok(p.vx<0 && p.roll>0 && p.yaw>0 && p.y>5);
  run(10,{forward:-1,lift:-1});
  assert.equal(p.y,0);
  assert.equal(Math.hypot(p.vx,p.vy,p.vz),0);
});

test('fixed wing stall reduces lift and increases drag; span affects lift slope', () => {
  function coast(pitch, span=1.6) {
    const a = rig('plane',{thrust:0,span},{y:10,vz:-14,pitch});
    a.run(dt);
    return a;
  }
  const attached = coast(0.24), stalled = coast(0.55);
  assert.equal(attached.state.stalled,false);
  assert.equal(stalled.state.stalled,true);
  assert.ok(attached.p.vy>0 && attached.p.vy>stalled.p.vy);
  assert.ok(attached.state.airspeed>stalled.state.airspeed);
  assert.ok(attached.p.vy>coast(0.24,0.8).p.vy);
});

test('plane slip commands right; crosswind alone cannot supply forward lift', () => {
  const a = rig('plane',{}, {y:10,vz:-14,pitch:0.1});
  a.run(0.5,{side:1});
  assert.ok(a.p.vx>0);
  const b = rig('plane');
  b.run(2,{lift:1},10);
  assert.equal(b.p.y,0);
});

test('halving dt changes nominal six-second launch by less than 25 cm', () => {
  for (const profile of ['plane','uav','helicopter']) {
    const a = rig(profile), b = rig(profile);
    a.run(6,{lift:1,forward:1});
    b.run(6,{lift:1,forward:1},0,dt/2);
    assert.ok(Math.hypot(a.p.y-b.p.y,a.p.z-b.p.z)<0.25,profile);
  }
});
