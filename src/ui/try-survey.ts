import * as T from 'three';

// Horizontal fan of ideal ranges against the same proxies used by the sensors.
// No hidden route geometry is drawn. Pose is known, not estimated by SLAM.
export function scan(origin:T.Vector3, boxes:T.Box3[], hit:(x:number,z:number)=>void) {
  const ray=new T.Ray(origin), target=new T.Vector3();
  const nearby=boxes.filter(b=>origin.y>=b.min.y && origin.y<=b.max.y && b.distanceToPoint(origin)<=18);
  for(let i=0;i<360;i++) {
    const a=i*Math.PI/180;
    ray.direction.set(Math.sin(a),0,-Math.cos(a));
    let range=Infinity;
    for(const b of nearby) if(ray.intersectBox(b,target)) range=Math.min(range,target.distanceTo(origin));
    if(range<=18) hit(origin.x+ray.direction.x*range,origin.z+ray.direction.z*range);
  }
}

export function survey(canvas:HTMLCanvasElement, status:HTMLElement) {
  const layers=Array.from({length:4},()=>{
    const layer=document.createElement('canvas');
    layer.width=canvas.width;layer.height=canvas.height;
    return layer.getContext('2d')!;
  });
  const ctx=canvas.getContext('2d')!;
  const visits=new Set<number>();
  const junctions=[[0,-48],[0,-16],[32,-16],[0,16],[-24,32],[0,48]];
  const gates=[[0,-8,3],[-3,-17,6],[2,-26,9],[3,10,5],[-2,21,9],[0,30,4]];
  let last=new T.Vector3(Infinity,0,0);
  function reset() {
    visits.clear(); last.set(Infinity,0,0);
    for(const layer of layers) layer.clearRect(0,0,canvas.width,canvas.height);
  }
  function update(mine:boolean, origin:T.Vector3, yaw:number, boxes:T.Box3[], bounds:T.Box3) {
    const elevation=42*origin.y/bounds.max.y;
    const layer=!mine?0:elevation<6?0:elevation<14?1:elevation<22?2:3;
    const trail=layers[layer];
    const w=canvas.width,h=canvas.height;
    const k=Math.min((w-24)/(2*bounds.max.x),(h-24)/(2*bounds.max.z));
    const X=(x:number)=>w/2+x*k, Z=(z:number)=>h/2+z*k;
    const x=X(origin.x),z=Z(origin.z);
    if(origin.distanceTo(last)>.045) {
      if(mine) {
        trail.fillStyle='#d9e5ea';
        scan(origin,boxes,(u,v)=>trail.fillRect(X(u)-1,Z(v)-1,2.4,2.4));
      }
      trail.fillStyle='#42ac9e';trail.fillRect(x-1,z-1,3,3);
      last.copy(origin);
    }
    ctx.fillStyle='#151d23';ctx.fillRect(0,0,w,h);
    ctx.drawImage(trail.canvas,0,0);
    const points=mine?junctions:gates;
    const sx=bounds.max.x/(mine?48:18),sz=bounds.max.z/(mine?72:36);
    points.forEach(([u,v,y],i)=>{
      const dx=origin.x/sx-u,dz=origin.z/sz-v;
      if(mine ? Math.hypot(dx,dz)<3 : Math.abs(dx)<1.6 && Math.abs(dz)<1 && Math.abs(origin.y*24/bounds.max.y-y)<1.3) visits.add(i);
      if(mine&&!visits.has(i)) return;
      ctx.fillStyle=visits.has(i)?'#60e3bd':'#ffce79';
      ctx.font='bold 18px system-ui';ctx.fillText(String(i+1).padStart(2,'0'),X(u*sx)+9,Z(v*sz)+6);
      ctx.fillRect(X(u*sx)-4,Z(v*sz)-4,8,8);
    });
    ctx.save();ctx.translate(x,z);ctx.rotate(-yaw);ctx.beginPath();ctx.moveTo(0,-12);ctx.lineTo(8,9);ctx.lineTo(0,5);ctx.lineTo(-8,9);ctx.closePath();ctx.fillStyle='#fff';ctx.fill();ctx.restore();
    let text=`${visits.size} / ${points.length} ${mine?'junctions visited':'targets reached'}`;
    if(!mine && visits.size<points.length) {
      const i=points.findIndex((_,i)=>!visits.has(i));
      text+=` · ${i+1} ${i===0||i===5?'under':'over'} at ${(gates[i][2]*bounds.max.y/24).toFixed(1)} m`;
    }
    if(mine) text+=' · '+['Haulage','Gallery','Upper','Shaft'][layer]+' '+origin.y.toFixed(1)+' m';
    status.textContent=text;
  }
  return {reset,update};
}
