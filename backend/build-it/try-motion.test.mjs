import test from 'node:test';
import assert from 'node:assert/strict';
import {initial, step, imu} from '../../src/ui/try-motion.ts';

const dt = 1/120;
function run(p, profile, seconds, commands={}, wind=0, waterline=0, current=0) {
  const input = {forward:0, turn:0, side:0, lift:0, ...commands};
  for (let i=0; i<seconds*120; i++) step(p,profile,input,dt,wind,waterline,current);
}

test('walkers stay grounded and turn left toward -X', () => {
  for (const profile of ['humanoid','quadruped']) {
    const p = initial();
    run(p,profile,0.5,{turn:1});
    run(p,profile,1,{forward:1,lift:1},10);
    assert.ok(p.x<0 && p.z<0 && p.y===0);
  }
});

test('rotors hold altitude, drift with wind, and land', () => {
  for (const profile of ['uav','helicopter']) {
    const p = initial();
    run(p,profile,1,{forward:1},2);
    assert.deepEqual(p,initial());
    run(p,profile,1,{lift:1});
    run(p,profile,6,{},2);
    assert.ok(p.y>2 && p.vy<0.001 && p.x>5);
    run(p,profile,4,{lift:-1});
    assert.equal(p.y,0);
    assert.equal(p.vy,0);
  }
});

test('plane requires runway speed, cruises, banks left and lands under braking', () => {
  const p = initial();
  run(p,'plane',2,{forward:1,lift:1});
  assert.ok(p.z<0 && p.y===0);
  run(p,'plane',4,{forward:1,lift:1});
  assert.ok(p.y>5);
  run(p,'plane',2,{turn:1});
  assert.ok(p.roll>0 && p.yaw>0 && p.vx<0);
  run(p,'plane',9,{forward:-1,lift:-1});
  assert.equal(p.y,0);
  assert.equal(Math.hypot(p.vx,p.vy,p.vz),0);
});

test('boat recovers equilibrium, drifts with water and wind, and steers left', () => {
  const p = initial();
  p.y = 5;
  run(p,'boat',6,{lift:-1},5,4,1);
  assert.ok(Math.abs(p.y-4)<0.001 && Math.abs(p.vy)<0.001);
  assert.ok(Math.abs(p.vx-1.2)<0.001);
  run(p,'boat',3,{forward:1},0,4);
  run(p,'boat',1,{forward:1,turn:1},0,4);
  assert.ok(p.yaw>0 && p.vx<0 && p.vz<0);
  run(p,'boat',12,{},0,4);
  assert.ok(Math.hypot(p.vx,p.vz)<0.01);
});

test('sub dives to the bed, blocks wind underwater and surfaces faster under power', () => {
  const p = {...initial(),y:3};
  run(p,'sub',6,{lift:-1},0,3);
  assert.equal(p.y,0);
  assert.equal(p.vy,0);
  run(p,'sub',4,{lift:-1},12,3,-1);
  assert.ok(Math.abs(p.vx+1)<0.001);
  const passive = {...p};
  run(passive,'sub',1,{},0,3);
  run(p,'sub',1,{lift:1},0,3);
  assert.ok(p.y>passive.y && passive.y>0);
  run(p,'sub',10,{lift:1},0,3);
  assert.ok(Math.abs(p.y-3)<0.001 && Math.abs(p.vy)<0.001);
  run(passive,'sub',20,{},0,3);
  assert.ok(Math.abs(passive.y-3)<0.001);
});

test('placement modes move slowly in all axes', () => {
  for (const profile of ['fit','arm','device']) {
    const p = initial();
    run(p,profile,1,{lift:1,side:1,forward:1});
    assert.ok(p.x>0 && p.y>0 && p.z<0 && Math.hypot(p.x,p.y,p.z)<0.6);
  }
});

test('IMU resolves gravity, free fall and yaw rate in rolled body frame', () => {
  const p = initial();
  assert.deepEqual(imu(p,p,dt).accel,[0,9.80665,0]);
  const falling = imu(p,{...p,vy:-9.80665*dt},dt);
  assert.ok(Math.hypot(...falling.accel)<1e-10);
  p.roll = Math.PI/2;
  const {accel,gyro} = imu(p,{...p,yaw:dt},dt);
  assert.ok(Math.abs(accel[0]-9.80665)<1e-10 && Math.abs(gyro[0]-1)<1e-10);
});
