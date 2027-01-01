import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import * as T from '../../vendor/three/build/three.module.js';
import {initial} from '../../src/ui/try-motion.ts';
import {physics} from '../../src/ui/try-physics.ts';
// Match the viewer's import map without installing a separate Three package.
const hooks=registerHooks({resolve(name,context,next){
  if(name==='three') return {shortCircuit:true,url:new URL('../../vendor/three/build/three.module.js',import.meta.url).href};
  return next(name,context);
}});
const {cargoControls}=await import('../../src/ui/try-cargo.ts');
hooks.deregister();

const dt=1/120;
const bounds=new T.Box3(new T.Vector3(-10,0,-10),new T.Vector3(10,10,10));
const box=(x,y)=>new T.Box3().setFromCenterAndSize(new T.Vector3(x,y,0),new T.Vector3(.4,.4,.4));
const advance=(sim,mu=.5,h=dt)=>sim.resolve(initial(),box(-8,.2),5,mu,h);

test('commanded motion integrates once and the model rebounds from a fixture',()=>{
  const sim=physics(bounds,0,false), p={...initial(),vx:2};
  sim.add(box(1,.2));
  let hit=false;
  for(let i=0;i<50;i++) {
    p.x+=p.vx*dt;
    hit=sim.resolve(p,box(p.x,.2),2,.5,dt)||hit;
    if(!hit) assert.ok(Math.abs(p.x-(i+1)*2*dt)<1e-10);
    assert.ok(p.x<.63);
  }
  assert.ok(hit && p.vx<=0 && p.x<.63);
});

test('sliding cargo loses approximately μg per second, independent of tick rate',()=>{
  function slide(mu,h) {
    const sim=physics(bounds,0,false), body=sim.add(box(0,.19999),2);
    body.velocity.x=3;
    for(let i=0;i<Math.round(.2/h);i++) advance(sim,mu,h);
    return body.velocity.x;
  }
  for(const h of [dt,dt/2]) {
    const loss=slide(0,h)-slide(.2,h);
    assert.ok(Math.abs(loss-.2*9.80665*.2)<.03,String(loss));
  }
});

test('crane follows its target after idling and transfers motion to a crate',()=>{
  const sim=physics(bounds,0,false), crane=sim.add(box(0,.2)), crate=sim.add(box(.45,.2),5);
  for(let i=0;i<150;i++) {sim.move(crane,box(0,.2),dt);advance(sim);}
  for(let i=1;i<=30;i++) {sim.move(crane,box(i*dt,.2),dt);advance(sim);}
  assert.ok(Math.abs(crane.position.x-.25)<1e-10);
  assert.ok(crate.position.x>.64 && crate.velocity.x>.9);
});

test('submerged lightweight cargo does not launch through the ceiling',()=>{
  const sim=physics(bounds,5,true), body=sim.add(box(0,1),.01);
  for(let i=0;i<240;i++) {
    advance(sim);
    assert.ok(body.velocity.y<5 && body.position.y<7);
  }
  assert.ok(body.position.y>4.9);
});

test('cargo selection, meshes, readout and sensor boxes follow the same body',()=>{
  const sim=physics(bounds,0,false), meshes=[new T.Group(),new T.Group()];
  const world={boxes:[box(1,2),box(4,2)],loose:[1,0].map(index=>({index,mesh:meshes[index]}))};
  const object={options:[],value:'-1',add(){}}, cargoRead={};
  const fields={object,cargoRead,add:{},cargoMass:2,push:30};
  const ui={get:k=>fields[k],num:k=>fields[k],set:(k,v)=>fields[k]=v};
  const old=globalThis.Option;
  globalThis.Option=class {};
  let controls;
  try { controls=cargoControls(ui,world,sim,bounds,0,()=>box(-8,.2)); }
  finally { if(old===undefined) delete globalThis.Option; else globalThis.Option=old; }
  const input={side:1,forward:0,lift:0,turn:1};
  assert.equal(controls.control(input,dt),false);
  object.value='1';object.onchange();fields.cargoMass=2;
  assert.equal(controls.control(input,dt),true);
  advance(sim);controls.sync();
  assert.equal(meshes[0].position.x,1);
  assert.ok(meshes[1].position.x>4 && meshes[1].quaternion.y>0);
  assert.ok(world.boxes[1].getCenter(new T.Vector3()).distanceTo(meshes[1].position)<1e-10);
  assert.match(cargoRead.textContent,/19\.6 N weight/);
});
