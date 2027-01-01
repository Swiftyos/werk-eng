import * as T from 'three';
import type {CadViewport} from '../../vendor/viewport/viewport.js';

type Profile = Record<'bell'|'pod'|'boom',number[]>;
export type Field = {kind:'aircraft'; backend?:string; outerShape?:number[]; speed:number; angle:number; dx:number; origin:number[];
  rotation:number[]; shape:number[]; lines:number[][]; pressure:number[][]; mean:number[]}
  | {kind:'drive'; cases:Profile[]; axes:Profile} | {kind:'roll'; arm:number; port:number[]};
export const ramps = {
  aircraft: ['#234ad0','#66b9ff','#e4edf3','#ffad54','#e83b20'],
  drive: ['#382a86','#8e3db0','#dc4778','#ff903a','#ffdc73'],
  roll: ['#347bff','#65c3fe','#e4edf3','#52d3bf','#10af83'],
};

export function fieldScene(vp:CadViewport, field:Field) {
  const air = field.kind === 'aircraft', heat = field.kind === 'drive';
  const overlay = new T.Group(), frame = new T.Group();
  overlay.name = 'study-'+field.kind;
  overlay.add(frame);
  const palette = ramps[field.kind].map(c=>new T.Color(c));
  const color = (t:number) => {
    const v = T.MathUtils.clamp(t,0,1)*4, i = Math.min(3,Math.floor(v));
    return palette[i].clone().lerp(palette[i+1],v-i);
  };
  const samples = heat ? field.cases.flatMap(c=>Object.values(c).flat()) : air ? field.pressure.map(p=>p[3]) : field.port;
  const limit = Math.ceil(Math.max(...samples.map(Math.abs)));
  const low = heat ? Math.floor(Math.min(...samples)) : -limit;
  const paint = (v:number) => color((v-low)/(limit-low));
  const surface = new T.MeshBasicMaterial({side:T.DoubleSide,toneMapped:false});
  const neutral = new T.MeshStandardMaterial({color:heat ? 0x5b6077 : 0x94a6bd,roughness:.78,metalness:.08});
  const dark = new T.MeshStandardMaterial({color:0x39465c,roughness:.8});
  const pods:T.Mesh[] = [];
  // Sample the solver's axial profiles in CAD metres. Discard unmodelled regions
  // of the tube and lower pod, leaving the neutral CAD surface underneath.
  const thermal = new Map<keyof Profile,T.DataTexture>();
  function addProfile(mesh:T.Mesh, key:keyof Profile) {
    if (!heat) return;
    const n = field.cases[0][key].length;
    const map = thermal.get(key) ?? new T.DataTexture(new Uint8Array(4*n),n,1);
    thermal.set(key,map);
    map.colorSpace = T.SRGBColorSpace;
    const mat = new T.MeshBasicMaterial({map,toneMapped:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2});
    const [a,b] = field.axes[key];
    mat.customProgramCacheKey = ()=>key;
    mat.onBeforeCompile = shader=>{
      shader.uniforms.ends = {value:new T.Vector2(a,b)};
      shader.vertexShader = 'varying vec3 cad;\n'+shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\ncad = position;');
      shader.fragmentShader = 'uniform vec2 ends; varying vec3 cad;\n'+shader.fragmentShader.replace('#include <map_fragment>',
        `float u = ${key==='boom' ? '1.0-cad.y/(cad.y<0.0 ? ends.x : ends.y)' : '(cad.z-ends.x)/(ends.y-ends.x)'};
        if(u< -0.00001 || u>1.00001) discard;
        diffuseColor *= texture2D(map,vec2((u*${n-1}.0+0.5)/${n}.0,0.5));`);
    };
    frame.add(new T.Mesh(mesh.geometry.clone(),mat));
  }
  // Keep editor resources untouched.
  for (const [id,part] of vp.parts) {
    const group = (part.group as T.Group).clone();
    group.position.copy(part.restPosition as T.Vector3);
    group.quaternion.copy(part.restQuaternion as T.Quaternion);
    group.scale.copy(part.restScale as T.Vector3);
    group.updateMatrixWorld(true);
    group.traverse(obj=>{
      if (!(obj instanceof T.Mesh)) return;
      const geo = obj.geometry.clone().applyMatrix4(obj.matrixWorld);
      const motor = /_(bell|pod|rim|base)$/.test(id);
      const mesh = new T.Mesh(geo, air ? surface : /blade|tyre|boom|barrel|iris/.test(id) ? dark : neutral);
      if (motor && field.kind === 'roll') pods.push(mesh);
      const key = id.split('_').pop();
      if (heat && (key==='boom'||key==='bell'||key==='pod')) addProfile(mesh,key);
      mesh.name = id;
      frame.add(mesh);
    });
  }
  const streamlines = new T.Group();
  overlay.add(streamlines);
  const texture = new T.DataTexture();
  if (air) {
    // Flatten the sparse fluid-cell lattice into an atlas. Search outward from
    // the real CAD surface along its local normal; leave missing values grey.
    const [nx,ny,nz] = field.shape;
    const width = 2048, height = Math.ceil(nx*ny*nz/width);
    const bytes = new Uint8Array(width*height*4);
    for (const [x,y,z,p] of field.pressure) {
      const c = paint(p).convertLinearToSRGB();
      bytes.set([255*c.r,255*c.g,255*c.b,255],4*(x+nx*(y+ny*z)));
    }
    texture.image = {data:bytes,width,height};
    texture.colorSpace = T.SRGBColorSpace;
    texture.needsUpdate = true;
    surface.map = texture;
    surface.onBeforeCompile = shader=>{
      shader.uniforms.basis = {value:new T.Matrix3().fromArray(field.rotation).transpose()};
      shader.uniforms.offsetM = {value:new T.Vector3().fromArray(field.origin)};
      shader.uniforms.spacing = {value:field.dx};
      shader.uniforms.grid = {value:new T.Vector3(nx,ny,nz)};
      shader.vertexShader = 'varying vec3 cad, outward;\n'+shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\ncad=position; outward=normal;');
      shader.fragmentShader = 'uniform mat3 basis; uniform vec3 offsetM,grid; uniform float spacing; varying vec3 cad,outward;\n'+shader.fragmentShader.replace('#include <map_fragment>', `
        vec3 cell = (basis*cad-offsetM)/spacing;
        vec3 dir = basis*normalize(outward);
        vec4 sampleP = vec4(0.);
        for(int i=0;i<7;i++) {
          vec3 pos = floor(cell + dir*float(i)*.35);
          float j = pos.x+grid.x*(pos.y+grid.y*pos.z);
          vec2 sizeP = vec2(${width}.0,${height}.0);
          sampleP = texture2D(map,(vec2(mod(j,sizeP.x),floor(j/sizeP.x))+.5)/sizeP);
          if(sampleP.a>.5) break;
        }
        diffuseColor.rgb = sampleP.a>.5 ? sampleP.rgb : vec3(.20,.23,.29);`);
    };
    const lineMat = new T.LineBasicMaterial({color:0x7aabd8,transparent:true,opacity:.38,depthWrite:false});
    for (const path of field.lines) {
      const geo = new T.BufferGeometry();
      geo.setAttribute('position',new T.Float32BufferAttribute(path,3));
      streamlines.add(new T.Line(geo,lineMat));
    }
  }
  const markers = new T.Group();
  frame.add(markers);
  const arrows:T.ArrowHelper[] = [];
  const port = new T.MeshBasicMaterial(), starboard = new T.MeshBasicMaterial();
  const pivot = new T.Vector3(0,0,.32);
  if (field.kind === 'roll') {
    frame.position.copy(pivot).negate();
    overlay.position.copy(pivot);
    pods.forEach(m=>{m.material = m.name.startsWith('port') ? port : starboard;});
  }
  if (field.kind==='roll') for (const pod of pods.filter(m=>m.name.endsWith('_bell'))) {
      const origin = new T.Box3().setFromObject(pod).getCenter(new T.Vector3());
      origin.x = Math.sign(origin.x)*field.arm;
      const arrow = new T.ArrowHelper(new T.Vector3(0,0,1),origin,.2);
      // ArrowHelper shares its built-in geometries across instances.
      arrow.line.geometry = arrow.line.geometry.clone(); arrow.cone.geometry = arrow.cone.geometry.clone();
      arrows.push(arrow); markers.add(arrow);
  }
  const original = {visible:vp.modelRoot.visible, pose:vp.getCameraPose(), inset:vp.inset};
  vp.modelRoot.visible = false;
  vp.scene.add(overlay);
  let isolated = false;
  function fit(right:number,bottom:number) {
    const w = vp.container.clientWidth, h = vp.container.clientHeight;
    const visible = Math.max(.1,Math.min((w-right)/h/1.65,(h-bottom)/h/1.14));
    const distance = 1/(visible*Math.tan(T.MathUtils.degToRad(vp.camera.fov/2)));
    const target = isolated ? new T.Box3().setFromObject(frame.getObjectByName('starboard_front_bell')!).getCenter(new T.Vector3()) : new T.Vector3(0,.075,.34);
    vp.controls.target.copy(target);
    vp.camera.position.copy(target).addScaledVector(new T.Vector3(.42,-1,.68).normalize(), distance*(isolated ? .14 : 1.06));
    vp.setInset({right,bottom});
    vp.controls.update(); vp.dirty = true;
  }
  function update(index:number,y:number,delta:number) {
    if (air) return;
    if (heat) {
      for (const [key,map] of thermal) {
        field.cases[index][key].forEach((v,i)=>{
          const c = paint(v).convertLinearToSRGB();
          (map.image.data as Uint8Array).set([255*c.r,255*c.g,255*c.b,255],4*i);
        });
        map.needsUpdate = true;
      }
    } else {
      const left = field.port[index];
      overlay.rotation.y = -T.MathUtils.degToRad(y);
      port.color.copy(paint(left)); starboard.color.copy(paint(delta));
      for (const arrow of arrows) {
        const force = arrow.position.x<0 ? left : delta;
        arrow.visible = Math.abs(force)>.02;
        arrow.setDirection(new T.Vector3(0,0,Math.sign(force)));
        arrow.setLength(.055+.11*Math.abs(force),.05,.035);
        arrow.setColor(paint(force));
      }
    }
    vp.dirty = true;
  }
  function isolate(on:boolean) {
    isolated = on;
  }
  function close() {
    overlay.removeFromParent();
    const materials = new Set<T.Material>([surface,neutral,dark,port,starboard]);
    overlay.traverse(o=>{
      if (o instanceof T.Mesh || o instanceof T.Line) {
        o.geometry.dispose(); materials.add(o.material);
      }
    });
    materials.forEach(m=>m.dispose()); texture.dispose(); thermal.forEach(map=>map.dispose());
    vp.modelRoot.visible = original.visible;
    vp.setInset(original.inset); vp.setCameraPose(original.pose); vp.dirty = true;
  }
  return {low,limit,update,fit,close,isolate,streamlines};
}
