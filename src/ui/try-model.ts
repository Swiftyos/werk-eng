import * as T from 'three';
import {advanceJoint,boxHinge} from './try-joint.ts';
import {rotors} from './try-rotors.ts';
import type {CadViewport} from '../../vendor/viewport/viewport.js';
import type {panel} from './try-panel.ts';

// Only the transform tree belongs to this session. Geometry and material
// buffers remain owned by the CAD viewport, even when the session closes.
export function prepareModel(viewport:CadViewport, ui:ReturnType<typeof panel>) {
  const {get,num} = ui;
  const body = new T.Group(), base = new T.Group(), root = new T.Group();
  body.add(base); base.add(root);

  const parts:T.Object3D[] = [];
  const select = get('part') as unknown as HTMLSelectElement;
  for (const [id,record] of viewport.parts) {
    const source = record.group as T.Object3D;
    if (!source) continue;
    const child = source.clone();
    child.visible = true;
    child.position.copy(record.restPosition as T.Vector3);
    child.quaternion.copy(record.restQuaternion as T.Quaternion);
    child.scale.copy(record.restScale as T.Vector3);
    child.traverse(node=>{if ((node as T.Line).isLine) node.visible=false;});
    root.add(child);
    select.add(new Option(id,String(parts.length)));
    parts.push(child);
  }
  const envelope = new T.Box3(), size = new T.Vector3();
  const names=Array.from(select.options,o=>o.text);
  const bounds=parts.map(()=>new T.Box3()), fixed=new T.Box3();
  function measure() {
    root.rotation.set(-Math.PI/2,T.MathUtils.degToRad(num('heading')),0,'YXZ');
    root.quaternion.multiply(viewport.modelRoot.quaternion);
    root.scale.setScalar(viewport.worldToMm*.001*num('scale'));
    base.remove(root);
    root.updateMatrixWorld(true);
    envelope.makeEmpty();
    parts.forEach((part,i)=>envelope.union(bounds[i].setFromObject(part,true)));
    base.add(root);
    if (envelope.isEmpty()) throw new Error('Open a 3D model before starting Try it.');
    envelope.getCenter(base.position).negate();
    base.position.y = -envelope.min.y;
    envelope.translate(base.position).getSize(size);
  }
  measure();
  const rest = parts.map(part=>part.matrix.clone());
  const motors=rotors(root,parts,names);
  // These pieces are transformed every frame by try-rotors in flight modes.
  const driven=names.map(name=>{
    const prefix=name.match(/^(port_front|port_rear|starboard_front|starboard_rear|pusher)_(hub|cap|blade_-?1|flash_-?1)$/)?.[1];
    return !!(motors.count && prefix && ['hub','blade_1','blade_-1'].every(id=>names.includes(prefix+'_'+id)));
  });
  const conflict=(i:number)=>driven[i] && ['plane','uav','helicopter'].includes(profile.value);
  const keys=['axis','pivot','rotate','jointMode','partMass','torque','strength','jointLoad','jointMin','jointMax'] as const;
  const read=()=>({axis:get('axis').value,pivot:num('pivot'),rotate:num('rotate'),jointMode:get('jointMode').value,
    partMass:num('partMass'),torque:num('torque'),strength:num('strength'),jointLoad:num('jointLoad'),
    jointMin:num('jointMin'),jointMax:num('jointMax')});
  const defaults=read();
  const settings=parts.map(()=>({...defaults}));
  const active=new Set<number>();
  const {degToRad,radToDeg}=T.MathUtils;
  const local:T.Box3[]=[];
  function configure(i:number) {
    const part=parts[i], cfg=settings[i];
    if (!local[i]) {
      root.remove(part);
      part.matrix.identity().decompose(part.position,part.quaternion,part.scale);
      local[i]=new T.Box3().setFromObject(part,true);
      root.add(part);
      rest[i].decompose(part.position,part.quaternion,part.scale);
    }
    const box=local[i], pivot=box.getCenter(new T.Vector3());
    if (!box.isEmpty()) pivot.lerpVectors(box.min,box.max,cfg.pivot/100);
    const index='XYZ'.indexOf(cfg.axis), u=(index+1)%3, v=(index+2)%3;
    const axis=new T.Vector3().setComponent(index,1);
    const scale=new T.Vector3(), orientation=new T.Quaternion();
    rest[i].decompose(new T.Vector3(),orientation,scale);
    const span=box.getSize(new T.Vector3()).multiply(scale).multiplyScalar(root.scale.x);
    const state=boxHinge(cfg.partMass,span.getComponent(u),span.getComponent(v),cfg.pivot/100);
    const drive={target:degToRad(cfg.rotate),torque:cfg.torque,load:cfg.jointLoad,strength:cfg.strength,
      min:degToRad(Math.min(cfg.jointMin,cfg.jointMax)),max:degToRad(Math.max(cfg.jointMin,cfg.jointMax))};
    return {axis,pivot,u,v,orientation,state,drive};
  }
  const hinges:ReturnType<typeof configure>[]=[];
  const turn=new T.Matrix4(), pose=new T.Matrix4(), offset=new T.Vector3(), gravity=new T.Vector3();
  const inverse=new T.Quaternion();
  function move(i:number,dt:number) {
    const {axis,pivot,u,v,orientation,state,drive}=hinges[i];
    if (active.has(i)) {
      inverse.copy(body.quaternion).multiply(root.quaternion).multiply(orientation).invert();
      gravity.set(0,-9.80665,0).applyQuaternion(inverse);
      advanceJoint(state,drive,gravity.getComponent(u),gravity.getComponent(v),dt);
    } else state.angle=drive.target;
    const part=parts[i];
    turn.makeRotationAxis(axis,state.angle);
    turn.setPosition(offset.copy(pivot).applyMatrix4(turn).negate().add(pivot));
    pose.multiplyMatrices(rest[i],turn).decompose(part.position,part.quaternion,part.scale);
    if (active.has(i)) {
      // Conservative rotated local box; no vertex visits in the physics loop.
      bounds[i].copy(local[i]).applyMatrix4(pose.premultiply(root.matrix));
    } else {
      base.remove(root); root.updateWorldMatrix(false,false);
      bounds[i].setFromObject(part,true); base.add(root);
    }
  }
  function refresh() {
    fixed.makeEmpty();
    bounds.forEach((box,i)=>{if (!active.has(i)) fixed.union(box);});
    updateEnvelope();
  }
  function updateEnvelope() {
    envelope.copy(fixed);
    for (const i of active) envelope.union(bounds[i]);
    envelope.translate(base.position).getSize(size);
  }
  const output=get('jointRead'), profile=get('profile');
  function report() {
    const i=select.selectedIndex, cfg=settings[i];
    if (!cfg) return;
    let text='Manual · kinematic';
    if (conflict(i)) text='Flight motor controls this part';
    else if (active.has(i)) {
      const j=hinges[i].state;
      const rating=!cfg.strength?'rating unknown':j.overload?'OVERLOAD':'within rating';
      text=j.inertia>0 ? radToDeg(j.angle).toFixed(1)+'° · I ≈ '+j.inertia.toPrecision(3)+' kg·m² · motor '+j.motor.toPrecision(3)+' N·m · gravity '+j.gravity.toPrecision(3)+' N·m · '+rating : 'No inertia about this axis';
      if (cfg.jointMin>cfg.jointMax) text+=' · limits swapped';
    }
    if (output.textContent!==text) output.textContent=text;
  }
  select.onchange=()=>{
    for (const key of keys) get(key).value=String(settings[select.selectedIndex][key]);
    report();
  };
  function change() {
    const i=select.selectedIndex, old=hinges[i]?.state, prev=settings[i];
    settings[i]=read();
    if (conflict(i)) return report();
    const hinge=hinges[i]=configure(i);
    hinge.state.angle=old?.angle??0;
    if (old && active.has(i) && prev.axis===settings[i].axis && prev.pivot===settings[i].pivot) {
      hinge.state.speed=old.speed;
    }
    if (settings[i].jointMode==='servo') active.add(i); else active.delete(i);
    move(i,0); refresh(); report();
  }
  for (const key of keys) get(key).oninput=change;
  function joints(dt:number) {
    if (!active.size) return;
    for (const i of active) move(i,dt);
    updateEnvelope();
    if (active.has(select.selectedIndex)) report();
  }
  function reset() {
    motors.reset(); active.clear(); hinges.length=0;
    parts.forEach((part,i)=>{
      rest[i].decompose(part.position,part.quaternion,part.scale);
      settings[i].rotate=0;
    });
    get('rotate').value='0'; measure();
    settings.forEach((cfg,i)=>{
      if (cfg.jointMode==='servo' && !conflict(i)) {
        hinges[i]=configure(i); active.add(i); move(i,0);
      }
    });
    refresh(); report();
  }
  report();
  return {body,envelope,size,reset,motors,joints};
}
