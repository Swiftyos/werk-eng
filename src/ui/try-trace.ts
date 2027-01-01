import * as T from 'three';
import type {createWorld} from './try-world.ts';

type World = ReturnType<typeof createWorld>;
export function trace(world:World, id:string, bounds:T.Box3, level:number, ray:T.Ray, loss:(key:string)=>number) {
  const point = new T.Vector3();
  const {origin:o, direction:d} = ray;
  let range = Infinity, key = '', cosine = 0;
  function hit(distance:number, material:string, incidence:number) {
    if (distance > 1e-6 && distance < range) {
      range = distance; key = material; cosine = Math.abs(incidence);
    }
  }
  if (d.y < 0) hit(-o.y/d.y, level || id==='mine' ? 'rock' : id==='home' ? 'wood' :
    world.indoor || id==='inspection' ? 'concrete' : id==='runway' ? 'asphalt' : 'foliage', d.y);
  if (level && d.y) hit((level-o.y)/d.y,'water',d.y);
  if (world.indoor) {
    const wall = id==='mine' ? 'rock' : id==='home' ? 'plaster' : 'concrete';
    if (d.y>0) hit((bounds.max.y-o.y)/d.y,wall,d.y);
    for (const axis of ['x','z'] as const) {
      if (!d[axis]) continue;
      const t = ((d[axis]>0 ? bounds.max : bounds.min)[axis]-o[axis])/d[axis];
      ray.at(t,point);
      const door = axis==='z' && d.z<0 && (id==='garage'||id==='workshop') &&
        Math.abs(point.x)<bounds.max.x*(id==='garage' ? 4.6/7 : .5) && point.y<bounds.max.y*(id==='garage' ? 2.72/3.4 : 2.72/5);
      hit(t,door?'steel':wall,d[axis]);
    }
  }
  // Beacon one metre above the surface at spawn, or lower for short rooms.
  const link = new T.Vector3(0, Math.min(bounds.max.y,level+1), 0).sub(o);
  const rfDistance = link.length(), depth = Math.max(0,level-o.y);
  const rfWater = depth ? rfDistance*depth/link.y : 0;
  const radio = new T.Ray(o, link.normalize());
  let rfLoss = 0;
  world.boxes.forEach((box,i)=>{
    const material = world.materials[i];
    if (rfDistance && radio.intersectBox(box,point) && point.distanceTo(o)<rfDistance) rfLoss += loss(material);
    if (!ray.intersectBox(box,point)) return;
    const distance = point.distanceTo(o);
    if (distance>=range) return;
    for (const axis of ['x','y','z'] as const) {
      if (Math.min(Math.abs(point[axis]-box.min[axis]),Math.abs(point[axis]-box.max[axis]))<1e-6) {
        hit(distance,material,d[axis]); break;
      }
    }
  });
  return {range, key, cosine, depth, rfDistance, rfWater, rfLoss};
}
