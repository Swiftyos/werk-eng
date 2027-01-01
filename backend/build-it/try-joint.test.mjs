import test from 'node:test';
import assert from 'node:assert/strict';
import {advanceJoint,boxHinge} from '../../src/ui/try-joint.ts';

const dt=1/120;
const drive={min:-Math.PI,max:Math.PI,target:0,load:0,torque:0,strength:0};
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} vs ${b}`);

test('uniform box inertia includes off-axis pivot; gravity follows orientation',()=>{
  const center=boxHinge(3,2,0,.5), end=boxHinge(3,2,0,0);
  close(center.inertia,1); close(end.inertia,4);
  advanceJoint(center,drive,0,-10,dt);
  close(center.speed,0);
  advanceJoint(end,drive,0,-10,dt);
  close(end.gravity,-30); close(end.speed,-30/4*dt);
  end.angle=Math.PI/2;
  advanceJoint(end,drive,0,-10,0); close(end.gravity,0);
  advanceJoint(end,drive,-10,0,0); close(end.gravity,30);
});

test('motor saturates, damps to commanded angle, then droops under load',()=>{
  const j=boxHinge(1,1,.1,.5), servo={...drive,torque:2,target:1};
  advanceJoint(j,servo,0,0,dt); close(j.motor,2);
  for (let i=0;i<600;i++) advanceJoint(j,servo,0,0,dt);
  close(j.angle,1); close(j.speed,0);
  servo.load=-1;
  for (let i=0;i<600;i++) advanceJoint(j,servo,0,0,dt);
  close(j.motor,1); close(j.angle,1-.35/2);
});

test('independent hard stops cancel outward speed and permit reversal',()=>{
  const j=boxHinge(1,.1,.1,.5), free=boxHinge(1,.1,.1,.5);
  const d={...drive,min:-.1,max:.2,load:10};
  advanceJoint(j,d,0,0,dt); advanceJoint(free,{...d,max:1},0,0,dt);
  close(j.angle,.2); close(j.speed,0); assert.ok(free.angle>.2);
  advanceJoint(j,{...d,load:-10},0,0,dt);
  close(j.angle,-.1); close(j.speed,0);
});

test('rating warns about holding demand or motor torque without simulating breakage',()=>{
  for (const input of [{load:2},{target:1,torque:2}]) {
    const j=boxHinge(1,1,1,.5), unknown={...j};
    advanceJoint(j,{...drive,...input,strength:1},0,0,dt);
    advanceJoint(unknown,{...drive,...input},0,0,dt);
    assert.equal(j.overload,true); assert.equal(unknown.overload,false);
    close(j.angle,unknown.angle); close(j.speed,unknown.speed);
  }
});

test('small parts remain stable at 120 Hz',()=>{
  const j=boxHinge(.001,.002,.002,.5);
  for (let i=0;i<120;i++) advanceJoint(j,{...drive,target:.5,torque:1},0,0,dt);
  close(j.angle,.5); close(j.speed,0);
});
