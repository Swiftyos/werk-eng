import * as C from 'cannon-es';
import type {Pose} from './try-motion.ts';

type V={x:number;y:number;z:number};
type Bounds={min:V;max:V};
const gravity=9.80665;
const vector=(v:V)=>new C.Vec3(v.x,v.y,v.z);
const midpoint=(b:Bounds)=>vector(b.max).vadd(vector(b.min)).scale(.5);
const halfSize=(b:Bounds)=>vector(b.max).vsub(vector(b.min)).scale(.5);
export const grip:Record<string,number>={garage:.65,workshop:.65,industrial:.55,field:.38,outside:.58,inspection:.62,home:.42,mine:.48,runway:.75,lake:.32,ocean:.32};

// Cannon's GS solver clamps impulses, but its narrowphase supplies μmg
// per contact point. Share one μmg·dt budget per box pair and tangent.
class ContactSolver extends C.GSSolver {
  override solve(dt:number,world:C.World) {
    const counts=new Map<string,number>();
    const key=(e:C.FrictionEquation)=>e.bi.id+':'+e.bj.id;
    for(const e of world.frictionEquations) counts.set(key(e),(counts.get(key(e))||0)+.5);
    for(const e of world.frictionEquations) {
      e.maxForce*=dt/counts.get(key(e))!;
      e.minForce=-e.maxForce;
    }
    return super.solve(dt,world);
  }
}

// Vehicle orientation is controlled by its motion solver. Resolve its linear
// impulses against the world and free 6-DOF cargo here, never integrate a
// commanded displacement twice. Masks: fixtures 1, cargo 2, CAD 4, floor 8.
export function physics(bounds:Bounds, floor:number, salt:boolean) {
  const sim=new C.World({gravity:new C.Vec3(0,-gravity,0),allowSleep:true});
  sim.broadphase=new C.SAPBroadphase(sim);
  const solver=new ContactSolver();solver.iterations=18;sim.solver=solver;
  sim.defaultContactMaterial.restitution=.05;
  const cargo:C.Body[]=[];
  const shape=new C.Box(new C.Vec3(.1,.1,.1));
  const model=new C.Body({mass:1,fixedRotation:true,shape,collisionFilterGroup:4,collisionFilterMask:3,
    linearDamping:0,allowSleep:false});
  sim.addBody(model);
  function wall(x:number,y:number,z:number,rx:number,ry:number,rz:number,ground=false) {
    const b=new C.Body({shape:new C.Box(new C.Vec3(rx,ry,rz)),position:new C.Vec3(x,y,z),
      collisionFilterGroup:ground?8:1,collisionFilterMask:ground?2:6});
    sim.addBody(b);return b;
  }
  const {x,y,z}=bounds.max;
  wall(0,-1,0,x,1,z,true);
  wall(0,y+1,0,x,1,z);
  for(const sign of [-1,1]) {
    wall(sign*(x+1),y/2,0,1,y/2,z);
    wall(0,y/2,sign*(z+1),x,y/2,1);
  }
  function add(box:Bounds,mass=0) {
    const body=new C.Body({mass,position:midpoint(box),shape:new C.Box(halfSize(box)),
      collisionFilterGroup:mass?2:1,collisionFilterMask:mass?15:6});
    sim.addBody(body);
    if(mass) cargo.push(body);
    return body;
  }
  function move(body:C.Body,box:Bounds,dt:number) {
    if(!(dt>0 && Number.isFinite(dt))) return;
    body.type=C.Body.KINEMATIC;
    body.allowSleep=false;body.wakeUp();
    midpoint(box).vsub(body.position,body.velocity);
    body.velocity.scale(1/dt,body.velocity);
  }
  function force(index:number,mass:number,push:number,input:{side:number;forward:number;turn:number;lift:number}) {
    const body=cargo[index];
    if (!body) return;
    if(body.mass!==mass){body.mass=mass;body.updateMassProperties();body.wakeUp();}
    const {side,forward,turn,lift}=input;
    if(!side&&!forward&&!turn&&!lift) return;
    body.wakeUp();
    const f=push/Math.max(1,Math.hypot(side,forward,lift));
    body.force.set(f*side,f*lift,-f*forward);
    body.torque.y=push*turn*(body.shapes[0] as C.Box).halfExtents.x;
  }
  function resolve(p:Pose,box:Bounds,mass:number,friction:number,dt:number) {
    if(!(dt>0 && Number.isFinite(dt))) return false;
    sim.defaultContactMaterial.friction=Math.max(0,friction);
    const half=halfSize(box),center=midpoint(box);
    if(!shape.halfExtents.almostEquals(half,.0005)) {
      shape.halfExtents.set(Math.max(.001,half.x),Math.max(.001,half.y),Math.max(.001,half.z));
      shape.updateConvexPolyhedronRepresentation();shape.updateBoundingSphereRadius();model.updateBoundingRadius();
    }
    if(model.mass!==mass){model.mass=mass;model.updateMassProperties();}
    model.velocity.set(p.vx,p.vy,p.vz);
    model.position.copy(center);model.position.addScaledVector(-dt,model.velocity,model.position);
    model.aabbNeedsUpdate=true;
    // The profile has already applied gravity and any ground support.
    model.force.y=mass*gravity;
    for (const item of cargo) {
      if(!floor) continue;
      item.updateAABB();
      const a=item.aabb, depth=Math.max(0,Math.min(1,(floor-a.lowerBound.y)/(a.upperBound.y-a.lowerBound.y)));
      const displaced=item.shapes[0].volume()*depth*(salt?1025:998);
      if(!displaced) continue;
      // Approximate submerged fraction. Implicit drag avoids unstable tiny masses.
      // Dampen the entire free velocity, including this tick's buoyancy
      // and applied forces. Cannon adds gravity after this loop.
      const keep=1/(1+dt*displaced/item.mass*2);
      item.velocity.scale(keep,item.velocity);
      item.force.y+=gravity*(displaced-item.mass);
      item.force.scale(keep,item.force);
      item.force.y+=gravity*item.mass;
    }
    sim.step(dt);
    p.x+=model.position.x-center.x;p.y=Math.max(0,p.y+(model.position.y-center.y));p.z+=model.position.z-center.z;
    p.vx=model.velocity.x;p.vy=p.y===0?Math.max(0,model.velocity.y):model.velocity.y;p.vz=model.velocity.z;
    for(const item of cargo) item.updateAABB();
    return sim.contacts.some(c=>c.bi===model||c.bj===model);
  }
  return {add,move,force,resolve,cargo};
}
