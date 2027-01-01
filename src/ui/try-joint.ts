// A uniform box on a fixed hinge. U,V are cyclic local axes perpendicular
// to the hinge (e.g. Y,Z for X). SI units, radians, positive right-handed.
export function boxHinge(mass:number, width:number, height:number, pivot:number) {
  const u=width*(.5-pivot), v=height*(.5-pivot);
  return {
    mass,u,v,
    inertia:mass*((width*width+height*height)/12+u*u+v*v),
    angle:0, speed:0, gravity:0, motor:0, overload:false,
  };
}

type Drive = {target:number, min:number, max:number, torque:number, load:number, strength:number};

export function advanceJoint(j:ReturnType<typeof boxHinge>, drive:Drive, gu:number, gv:number, dt:number) {
  const {min,max,torque,load,strength}=drive;
  const clamp=(x:number)=>Math.max(min,Math.min(max,x));
  const target=clamp(drive.target);
  j.angle=clamp(j.angle);
  if (!(j.inertia>0)) return;
  const c=Math.cos(j.angle), s=Math.sin(j.angle);
  j.gravity=j.mass*((c*j.u-s*j.v)*gv-(s*j.u+c*j.v)*gu);
  const external=j.gravity+load;
  // Spring reaches stall at 0.35 rad error. Critical damping; evaluate the
  // PD command at the end of the step so tiny inertias don't cause chatter.
  const k=torque/.35, damping=2*Math.sqrt(k*j.inertia);
  const drag=damping+k*dt, denom=j.inertia+drag*dt;
  const spring=k*(target-j.angle)-drag*j.speed;
  const command=(j.inertia*spring-drag*dt*external)/denom;
  j.motor=Math.max(-torque,Math.min(torque,command));
  // Compare delivered torque and holding demand, not a hypothetical impact
  // force. The rating is advisory; it doesn't change the equation of motion.
  j.overload=strength>0 && Math.max(Math.abs(external),Math.abs(j.motor))>strength;
  j.speed+=dt*(j.motor+external)/j.inertia;
  j.angle=clamp(j.angle+dt*j.speed);
  if ((j.angle===min && j.speed<0) || (j.angle===max && j.speed>0)) j.speed=0;
}
