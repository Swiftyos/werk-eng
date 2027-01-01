import * as T from 'three';
import type {panel} from './try-panel.ts';
import type {createWorld} from './try-world.ts';
import type {physics} from './try-physics.ts';

export function cargoControls(ui:ReturnType<typeof panel>,world:ReturnType<typeof createWorld>,
    sim:ReturnType<typeof physics>,bounds:T.Box3,level:number,model:()=>T.Box3) {
  const {get,num,set}=ui;
  const select=get('object') as unknown as HTMLSelectElement;
  select.options.length=1;select.selectedIndex=0;
  // Physics registers cargo in world.boxes order, not mesh creation order.
  const objects=(world.loose||[]).slice().sort((a,b)=>a.index-b.index);
  const read=get('cargoRead');
  const fixtures=world.boxes.map((box,i)=>sim.add(box,objects.some(o=>o.index===i)?5:0));
  objects.forEach((_,i)=>select.add(new Option('Crate '+(i+1),String(i))));
  function choose(){
    const item=sim.cargo[+select.value];
    if(item) set('cargoMass',item.mass);
    read.textContent=item?'':'CAD controls active';
  }
  select.onchange=choose;choose();
  get('add').onclick=()=>{
    if(objects.length>=24){read.textContent='Limit of 24 loose objects.';return;}
    const box=model(), center=box.getCenter(new T.Vector3());
    const size=.4, point=new T.Vector3(), volume=new T.Box3();
    let clear=false;
    for(const [x,z] of [[box.max.x+.55,center.z],[box.min.x-.55,center.z],[center.x,box.min.z-.55],[center.x,box.max.z+.55]]) {
      point.set(x,Math.min(bounds.max.y-.21,level+.72),z);
      volume.setFromCenterAndSize(point,new T.Vector3(size,size,size));
      if(bounds.containsBox(volume)&&!world.boxes.some(b=>b.intersectsBox(volume))) {clear=true;break;}
    }
    if(!clear){read.textContent='No clear drop point beside the model.';return;}
    const mesh=new T.Group();
    const block=new T.Mesh(new T.BoxGeometry(size,size,size),new T.MeshStandardMaterial({color:0xd78631}));
    block.castShadow=block.receiveShadow=true;mesh.add(block);mesh.position.copy(point);world.group.add(mesh);
    const i=objects.length;
    objects.push({mesh,index:world.boxes.length});world.boxes.push(volume);world.materials.push('wood');
    sim.add(volume,num('cargoMass'));
    select.add(new Option('Test cube '+(i+1),String(i)));select.value=String(i);choose();
  };
  let travel=.6,drop=.8;
  function control(input:Parameters<typeof sim.force>[3],dt:number){
    const crane=world.crane;
    if(crane){
      const approach=(a:number,b:number)=>a+T.MathUtils.clamp(b-a,-dt*.12,dt*.12);
      travel=approach(travel,num('travel')/100);drop=approach(drop,num('drop')/100);
      crane.set(travel,drop);sim.move(fixtures[crane.index],world.boxes[crane.index],dt);
    }
    const index=+select.value;
    if(index<0) return false;
    sim.force(index,num('cargoMass'),num('push'),input);return true;
  }
  function sync(){
    objects.forEach(({mesh,index},i)=>{
      const item=sim.cargo[i], {position:p,quaternion:q,aabb}=item;
      mesh.position.set(p.x,p.y,p.z);mesh.quaternion.set(q.x,q.y,q.z,q.w);
      world.boxes[index].min.fromArray(aabb.lowerBound.toArray());
      world.boxes[index].max.fromArray(aabb.upperBound.toArray());
      if(+select.value===i) {
        const text=`${item.velocity.length().toFixed(2)} m/s · height ${p.y.toFixed(2)} m · ${(item.mass*9.80665).toFixed(1)} N weight`;
        if(read.textContent!==text) read.textContent=text;
      }
    });
  }
  return {control,sync};
}
