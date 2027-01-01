import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import * as T from '../../vendor/three/build/three.module.js';

const hooks=registerHooks({resolve(name,context,next){
  if(name==='three') return {shortCircuit:true,url:new URL('../../vendor/three/build/three.module.js',import.meta.url).href};
  return next(name,context);
}});
const {mine}=await import('../../src/ui/try-mine.ts');
const {scan}=await import('../../src/ui/try-survey.ts');
const {inspection}=await import('../../src/ui/try-inspection.ts');
hooks.deregister();

const scene=new T.Group(), solids=[];
const load=T.TextureLoader.prototype.load;
try {
  // No image decoder in Node; keep actual geometry and instance transforms.
  T.TextureLoader.prototype.load=()=>new T.Texture();
  mine(scene,(x,y,z,w,h,d,color,material)=>{
    solids.push({material,bounds:new T.Box3().setFromCenterAndSize(new T.Vector3(x,y,z),new T.Vector3(w,h,d))});
  });
} finally {
  T.TextureLoader.prototype.load=load;
}

test('mine geometry is finite and collision volumes respect the survey envelope',()=>{
  const envelope=new T.Box3(new T.Vector3(-48,-1e-6,-72),new T.Vector3(48,42.000001,72));
  for(const {bounds} of solids) assert.ok(envelope.containsBox(bounds));
  for(const child of scene.children) {
    child.computeBoundingSphere?.();
    child.geometry.computeBoundingSphere();
    assert.ok(Number.isFinite((child.boundingSphere??child.geometry.boundingSphere).radius));
  }
  assert.ok(scene.getObjectByName('Survey · blasted rock').geometry.index.count>30000);
});

// Sweep a 2 m wide vehicle over every segment (including its turn footprint).
function route(...points) {
  for(let i=1;i<points.length;i++) {
    const [a,b]=points[i-1], [c,d]=points[i];
    assert.ok(a===c || b===d);
    const sweep=new T.Box3().setFromCenterAndSize(new T.Vector3((a+c)/2,2,(b+d)/2),
      new T.Vector3(Math.abs(a-c)+2,3.9,Math.abs(b-d)+2));
    assert.ok(!solids.some(s=>s.bounds.intersectsBox(sweep)),`blocked ${a},${b} to ${c},${d}`);
  }
}

test('spawn, chase camera and three closed circuits including the ore-train bypass',()=>{
  route([0,10],[0,-16],[-32,-16],[-32,-48],[0,-48],[0,-16]);
  route([0,0],[0,-16],[32,-16],[32,16],[0,16],[0,0]);
  route([0,16],[-24,16],[-24,48],[2,48],[2,39],[0,39],[0,16]);
});

test('blind headings reach all three search targets and terminate against solid material',()=>{
  route([0,-48],[16,-48],[16,-64]);
  route([-24,32],[-40,32]);
  route([2,48],[24,48],[24,32],[39,32]);
  route([32,-16],[32,-40]);
  route([2,48],[2,55],[0,55],[0,61]);
  for(const [x,z] of [[16,-69],[-45,32],[45,32],[32,-45],[0,69],[13,0],[-16,-32]]) {
    assert.ok(solids.some(s=>s.material==='rock' && s.bounds.containsPoint(new T.Vector3(x,2,z))));
  }
});

test('survey only records first returns inside the scan plane and range',()=>{
  const wall=(z,y=1)=>new T.Box3(new T.Vector3(-2,y-1,z),new T.Vector3(2,y+1,z+1));
  const hits=[];
  scan(new T.Vector3(0,1,0),[wall(-12),wall(-5),wall(-3,4),wall(19)],(x,z)=>hits.push([x,z]));
  assert.ok(hits.length>30);
  assert.ok(hits.every(([,z])=>Math.abs(z+4)<1e-6));
});

test('both inspection runs clear a one metre diameter probe',()=>{
  const obstacles=[];
  inspection(new T.Group(),(x,y,z,w,h,d)=>obstacles.push(new T.Box3().setFromCenterAndSize(new T.Vector3(x,y,z),new T.Vector3(w,h,d))));
  assert.ok(obstacles.length>100);
  for(const path of [[[0,3,-8],[-3,6,-17],[2,9,-26]],[[3,5,10],[-2,9,21],[0,4,30]]]) {
    const a=new T.Vector3(0,3,0);
    for(const coords of path) {
      const b=new T.Vector3(...coords);
      for(let i=0;i<=120;i++) {
        const p=a.clone().lerp(b,i/120);
        assert.ok(obstacles.every(o=>o.distanceToPoint(p)>.5));
      }
      a.copy(b);
    }
  }
});

test('lift, upper crosscut and 42 m shaft clear a 3 m wide by 2 m high envelope',()=>{
  for(const [x,y,z,w,h,d] of [[0,10,-16,3,19,3],[16,18,-16,35,2,3],[32,21,-16,3,41,3],[0,12,0,3,23,3]]) {
    const path=new T.Box3().setFromCenterAndSize(new T.Vector3(x,y,z),new T.Vector3(w,h,d));
    assert.ok(!solids.some(s=>s.bounds.intersectsBox(path)));
  }
  for(const point of [[16,10,-16],[16,23,-16],[3,1,26],[-30,1,-33],[0,27,0]]) {
    assert.ok(solids.some(s=>s.material==='rock' && s.bounds.containsPoint(new T.Vector3(...point))));
  }
});
