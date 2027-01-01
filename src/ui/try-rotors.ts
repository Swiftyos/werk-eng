import * as T from 'three';

// Like Aura's whirl.ts (vendor/aura/LICENSE), replace the fast blades by
// their coverage around the axle. Approximate Kestrel's two tapered blades
// with radial stations and retain the narrow orange tip flash.
function sweep(radius:number, hub:number) {
  const geometry = new T.RingGeometry(hub,radius,96,32);
  const p = geometry.attributes.position, colors:number[] = [];
  const graphite = new T.Color(0x29313a), flash = new T.Color(0xff751d);
  for (let i=0;i<p.count;i++) {
    const x=p.getX(i), y=p.getY(i), r=Math.hypot(x,y)/radius;
    const chord = r<.55 ? .08+.09*r : .13-.15*(r-.55);
    const coverage = Math.pow(chord/(Math.PI*r),.62);
    const alpha = coverage*(1+.45*Math.cos(2*Math.atan2(y,x)));
    const color = r>.96 ? flash : graphite;
    colors.push(color.r,color.g,color.b,r>.999 ? 0 : alpha);
  }
  geometry.setAttribute('color',new T.Float32BufferAttribute(colors,4));
  const disc = new T.Mesh(geometry,new T.MeshBasicMaterial({
    vertexColors:true,transparent:true,depthWrite:false,side:T.DoubleSide,
  }));
  disc.renderOrder=7;
  disc.raycast=()=>{};
  return disc;
}

export function rotors(root:T.Group, parts:T.Object3D[], names:string[]) {
  const byName = new Map(parts.map((part,i)=>[names[i],part]));
  root.updateWorldMatrix(true,true);
  const local = root.matrixWorld.clone().invert();
  // Vertices in this GLB are offset from the assembly origin, not the
  // wrapper's origin. Measure in root space, ignoring CAD outlines.
  function bounds(part:T.Object3D, visit?:(point:T.Vector3)=>void) {
    const box = new T.Box3(), point = new T.Vector3();
    part.traverse(node=>{
      if (!(node instanceof T.Mesh)) return;
      const transform = local.clone().multiply(node.matrixWorld);
      const p = node.geometry.attributes.position;
      for (let i=0;i<p.count;i++) {
        point.fromBufferAttribute(p,i).applyMatrix4(transform);
        box.expandByPoint(point);
        visit?.(point);
      }
    });
    return box;
  }
  const groups = ['port_front','port_rear','starboard_front','starboard_rear','pusher'].flatMap(prefix=>{
    const hub = byName.get(prefix+'_hub');
    const tips = byName.get(prefix+'_flash_1') ?? byName.get(prefix+'_blade_1');
    if (!hub || !tips || !byName.has(prefix+'_blade_-1') || !byName.has(prefix+'_blade_1')) return [];
    const pusher = prefix==='pusher';
    const direction = prefix==='port_rear' || prefix==='starboard_front' ? -1 : 1;
    const axis = pusher ? new T.Vector3(0,1,0) : new T.Vector3(0,0,1);
    const box = bounds(hub), center = box.getCenter(new T.Vector3());
    let reach = 0;
    const radial = new T.Vector3();
    const tipBox = bounds(tips,point=>{
      reach=Math.max(reach,radial.subVectors(point,center).projectOnPlane(axis).length());
    });
    if (box.isEmpty() || tipBox.isEmpty()) return [];
    const spoke = tipBox.getCenter(new T.Vector3()).sub(center).projectOnPlane(axis).normalize();
    const bore = (box.max.x-box.min.x)/2;
    if (!(reach>bore && bore>0)) return [];
    const disc = sweep(reach,bore);
    disc.position.copy(center);
    const alignment = new T.Quaternion().setFromRotationMatrix(new T.Matrix4().makeBasis(
      spoke,new T.Vector3().crossVectors(axis,spoke),axis));
    const paints = new Map<T.Material,T.Material>();
    const meshes:{mesh:T.Mesh, original:T.Material|T.Material[], faded:T.Material|T.Material[]}[] = [];
    function fade(original:T.Material) {
      const existing = paints.get(original);
      if (existing) return existing;
      const copy = original.clone();
      copy.transparent=true; copy.depthWrite=false;
      paints.set(original,copy);
      return copy;
    }
    const pieces = ['hub','cap','blade_1','blade_-1','flash_1','flash_-1'].flatMap(suffix=>{
      const part = byName.get(prefix+'_'+suffix);
      if (!part) return [];
      const blade = suffix.startsWith('blade') || suffix.startsWith('flash');
      if (blade) part.traverse(mesh=>{
        if (!(mesh instanceof T.Mesh)) return;
        const original = mesh.material;
        meshes.push({mesh,original,faded:Array.isArray(original) ? original.map(fade) : fade(original)});
      });
      return [{part,blade,home:part.matrix.clone(),visible:part.visible}];
    });
    return [{pieces,meshes,paints,disc,alignment,axis,center,pusher,direction,angle:0,rate:0}];
  });
  const turn = new T.Matrix4(), pose = new T.Matrix4(), offset = new T.Vector3();
  let active = false;
  function reset() {
    if (!active) return;
    for (const g of groups) {
      g.rate=g.angle=0;
      g.disc.removeFromParent();
      for (const {part,home,visible} of g.pieces) {
        home.decompose(part.position,part.quaternion,part.scale);
        part.visible=visible;
      }
      for (const {mesh,original} of g.meshes) mesh.material=original;
    }
    active=false;
  }
  function update(dt:number,profile:string,speed:number,altitude:number,lift:number,forward:number) {
    const plane = profile==='plane';
    if (!plane && profile!=='uav' && profile!=='helicopter') return reset();
    if (!(dt>0)) return;
    const flying = altitude>.001;
    const hover = !plane && (flying || lift>0) ? .68+.32*lift : 0;
    const cruise = plane ? Math.max(0,(flying ? .65 : 0)+forward) :
      flying || lift>0 ? Math.max(forward,Math.min(.65,speed/14)) : 0;
    active=true;
    for (const g of groups) {
      const target = T.MathUtils.clamp(g.pusher ? cruise : hover,0,1);
      g.rate=T.MathUtils.damp(g.rate,target,target>g.rate ? 4 : 2.5,dt);
      if (!target && g.rate<.001) g.rate=0;
      // Illustrative visual speed, not simulated RPM. Limit apparent drift
      // to keep counter-rotation legible even when the frame rate drops.
      g.angle=(g.angle+g.direction*Math.min(.52,dt*(22*g.rate/(1+3*g.rate))))%(2*Math.PI);
      turn.makeRotationAxis(g.axis,g.angle);
      offset.copy(g.center).applyMatrix4(turn).negate().add(g.center);
      turn.setPosition(offset);
      const blur = T.MathUtils.smoothstep(g.rate,.1,.85);
      for (const {part,blade,home,visible} of g.pieces) {
        pose.multiplyMatrices(turn,home).decompose(part.position,part.quaternion,part.scale);
        part.visible=visible && (!blade || blur<1);
      }
      for (const [original,copy] of g.paints) copy.opacity=original.opacity*(1-blur);
      for (const {mesh,original,faded} of g.meshes) mesh.material=blur>0 ? faded : original;
      if (blur>0) {
        if (!g.disc.parent) root.add(g.disc);
        g.disc.quaternion.setFromAxisAngle(g.axis,g.angle).multiply(g.alignment);
        g.disc.material.opacity=blur;
      } else g.disc.removeFromParent();
    }
  }
  function dispose() {
    reset();
    for (const g of groups) {
      for (const copy of g.paints.values()) copy.dispose();
      g.disc.geometry.dispose(); g.disc.material.dispose();
    }
    groups.length=0;
  }
  return {count:groups.length,update,reset,dispose};
}
