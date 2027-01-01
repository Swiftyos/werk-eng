import * as T from 'three';

function surface(name:string,w:number,h:number,repeat:number) {
  function load(normal:boolean) {
    const url=new URL(`../../vendor/try-maps/${name}${normal?'_n':''}.jpg`,import.meta.url);
    const map=new T.TextureLoader().load(url.href);
    map.colorSpace=normal?T.NoColorSpace:T.SRGBColorSpace;
    map.wrapS=map.wrapT=T.RepeatWrapping;
    map.repeat.set(w/repeat,h/repeat);map.anisotropy=8;
    return map;
  }
  return new T.MeshStandardMaterial({map:load(false),normalMap:load(true),roughness:.81,normalScale:new T.Vector2(.65,.65)});
}
export function ground(id:string,g:T.Group,w:number,d:number,h:number,indoor:boolean) {
  function plane(name:string,width:number,length:number,scale:number,y=0) {
    const tile=new T.Mesh(new T.PlaneGeometry(width,length),surface(name,width,length,scale));
    tile.rotation.x=-Math.PI/2;tile.position.y=y;tile.receiveShadow=true;g.add(tile);
    return tile;
  }
  const wet=id==='lake'||id==='ocean';
  const base=id==='home'?'wood_floor':id==='mine'||wet?'sandy_gravel':id==='industrial'?'hangar_concrete_floor':indoor?'concrete_floor_02':'grass_ground';
  if(id!=='outside') {
    const floor=plane(base,w,d,base==='wood_floor'?3:4);
    if(id==='mine') floor.material.color.setHex(0x887f77);
    if(id==='industrial') floor.material.color.setScalar(1.24);
  }
  if (id==='ocean') {
    for(const side of [-1,1]) {
      const apron=plane('hangar_concrete_floor',55,d,12,16.409);
      apron.position.x=side*77.5;
      apron.material.color.setScalar(1.75);
      const back=plane('grass_ground',76,d+190,13,16.412);
      back.position.x=side*143;
    }
  }
  if (id==='runway') plane('asphalt_02',36,1500,6,.004);
  if (id==='inspection') plane('hangar_concrete_floor',36,72,9,.002);
  if (id==='outside') {
    const path=plane('concrete_floor_02',6,d,4,.003);
    const cross=plane('concrete_floor_02',w,5,4,.005);
    cross.position.z=-12;
    for (const tile of [path,cross]) tile.material.color.setScalar(.58);
    const joint=new T.MeshStandardMaterial({color:0x5c584c});
    function seam(x:number,z:number,dx:number,dz:number){
      const strip=new T.Mesh(new T.PlaneGeometry(dx,dz),joint);
      strip.rotation.x=-Math.PI/2;strip.position.set(x,.009,z);g.add(strip);
    }
    for(let z=-d/2;z<d/2;z+=3) if(Math.abs(z+12)>2.5) seam(0,z,6,.014);
    for(let x=-w/2;x<w/2;x+=3) seam(x,-12,.014,5);
    for(const x of [-2.96,0,2.96]) seam(x,0,.018,d);
  }
  if (!indoor) return;
  if(id==='mine') {
    for(const [x,y,z,color,cd] of [[-7.9,11.4,-12,0xffc880,290],[9,7.45,-6,0xffb660,175],[12,20.8,-16,0x95edff,330],[39,16.4,-18,0xffc780,430],[-30,6.4,32,0xffc780,190]]) {
      const lamp=new T.PointLight(color,cd,19);
      lamp.position.set(x,y,z);g.add(lamp);
    }
  }
  const roof=plane(id==='mine'?'rock_wall_02':'painted_plaster_wall',w,d,3,h);
  roof.rotation.x=Math.PI/2;
  for (const k of [-1,1]) {
    const lamp=new T.PointLight(id==='mine'?0xffba68:k===1?0xffdfba:0xc9dfff,id==='mine'?40:26,12);
    lamp.position.set(k*Math.min(3,w*.27),Math.min(3.5,h-.28),k*2);g.add(lamp);
  }
}

export function finishScene(id:string,g:T.Group,indoor:boolean) {
  g.traverse(o=>{
    if (!(o instanceof T.InstancedMesh) || !o.material.isMeshStandardMaterial) return;
    if (o.name==='Scenery solids' || o.name==='Quay · steelwork' || o.name==='carriage' || o.name==='spreader') {
      // Match material grain in metres, independent of each instance's UV scale.
      const grain=surface('painted_plaster_wall',1,1,2);
      o.material.map=grain.map; o.material.normalMap=grain.normalMap;
      o.material.normalScale.set(.24,.24);
      o.material.onBeforeCompile=(shader:T.WebGLProgramParametersWithUniforms)=>{
        shader.vertexShader=shader.vertexShader.replace('#include <uv_vertex>',
          `#include <uv_vertex>
          vec3 p=(instanceMatrix*vec4(position,1.)).xyz;
          vec2 uvMeters=abs(normal.y)>.5?p.xz:(abs(normal.x)>.5?p.zy:p.xy);
          vMapUv=uvMeters*.52;
          vNormalMapUv=vMapUv;`);
        shader.fragmentShader=shader.fragmentShader.replace('#include <map_fragment>',
          `vec3 grain=texture2D(map,vMapUv).rgb;
          vec3 dirt=texture2D(map,vMapUv*.23).rgb;
          diffuseColor.rgb *= mix(vec3(.63),grain*1.28,.65)*clamp(dirt*1.7,.52,1.14);`);
      };
      grain.dispose();
    }
    if (o.geometry instanceof T.PlaneGeometry) {
      o.material.dispose();
      o.material=surface(id==='mine'?'rock_wall_02':'painted_plaster_wall',6,3,3);
    } else {
      o.castShadow=true;
      if (o.name==='Room detail · rock') {
        o.material.dispose();o.material=surface('rock_wall_02',2,2,2);o.material.color.setScalar(2);
      }
    }
  });
}
