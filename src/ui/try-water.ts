import * as T from 'three';

// Periodic wave spectrum. Store slopes rather than heights so mip filtering
// averages out unresolved capillaries instead of turning them into glitter.
function spectrum() {
  const n=256, field=new Float32Array(n*n*4), sine=new Float32Array(n);
  for(let i=0;i<n;i++) sine[i]=Math.sin(i*2*Math.PI/n);
  let seed=519;
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296);
  for(let i=0;i<96;i++) {
    const angle=(rand()-.5)*2.65, freq=4*10**rand();
    const x=Math.round(freq*Math.cos(angle)), z=Math.round(freq*Math.sin(angle));
    const phase=Math.floor(rand()*n);
    for(let j=0,k=0;j<n;j++) for(let a=0;a<n;a++,k+=4) {
      const s=(x*a+z*j+phase)&255, v=sine[s];
      field[k]+=v*x/freq; field[k+1]+=v*z/freq;
      field[k+2]+=sine[(s+64)&255];
    }
  }
  const bytes=new Uint8Array(field.length);
  for(let i=0;i<bytes.length;i++) bytes[i]=Math.max(0,Math.min(255,128+field[i]*6));
  const tex=new T.DataTexture(bytes,n,n);
  tex.wrapS=tex.wrapT=T.RepeatWrapping;
  tex.generateMipmaps=true; tex.minFilter=T.LinearMipmapLinearFilter;
  tex.magFilter=T.LinearFilter; tex.anisotropy=4; tex.needsUpdate=true;
  return tex;
}

const vertexShader=`
#include <common>
#include <fog_pars_vertex>
#include <shadowmap_pars_vertex>
varying vec3 point;
varying vec2 layoutUV;
void main(){
  vec4 worldPosition=modelMatrix*vec4(position,1.);
  point=worldPosition.xyz;
  layoutUV=uv-.5;
  vec4 mvPosition=viewMatrix*worldPosition;
  vec3 transformedNormal=normalMatrix*vec3(0.,1.,0.);
  gl_Position=projectionMatrix*mvPosition;
  #include <shadowmap_vertex>
  #include <fog_vertex>
}`;

const fragmentShader=`
#include <common>
#include <packing>
#include <fog_pars_fragment>
#include <lights_pars_begin>
#include <shadowmap_pars_fragment>
#include <shadowmask_pars_fragment>
uniform sampler2D waves, panorama, mirror;
uniform mat4 mirrorVP;
uniform vec4 vessel;
uniform bool reflectedScene;
uniform float clockTime, drift, sea, breeze;
uniform bool hasSky;
varying vec3 point;
varying vec2 layoutUV;

vec3 band(vec2 p){return texture2D(waves,p).rgb-vec3(128./255.);}
float boxDistance(vec2 p,vec2 halfSize){return length(max(abs(p)-halfSize,0.));}
// Unstretch to the authored quay, piles and buoy positions in try-world.
float contacts(vec2 p){
  float bank=mix(30.,50.,sea)-abs(p.x);
  float pile=.5+5.*clamp(floor((bank+2.)/5.),0.,mix(3.,5.,sea));
  float dz=abs(abs(p.y-sign(p.x)*16.)-1.78);
  float pier=boxDistance(vec2(bank-pile,dz),vec2(.24));
  float buoy=boxDistance(vec2(abs(p.x)-6.,p.y+14.),vec2(.5));
  return min(bank,min(pier,buoy));
}
vec3 skyColor(vec3 dir){
  dir.y=max(.018,abs(dir.y));
  dir=normalize(dir);
  if(hasSky) return texture2D(panorama,equirectUv(dir)).rgb*.88;
  return mix(vec3(.85,.94,1.),vec3(.16,.4,.76),dir.y);
}
void main(){
  vec2 p=point.xz;
  vec2 authored=layoutUV*mix(vec2(80.,-120.),vec2(120.,-200.),sea);
  vec3 V=normalize(cameraPosition-point);
  float t=clockTime;
  vec2 q=p-vec2(drift,0.);
  mat2 turn=mat2(.8,.6,-.6,.8);
  vec3 a=band((q-vec2(.83,.26)*t)/mix(18.,36.,sea));
  vec3 b=band((turn*q+vec2(-.49,.12)*t)/10.7+a.xy*.026);
  vec3 c=band((q-vec2(.29,-.11)*t)/3.82+b.xy*.021);
  vec3 d=band((turn*q-vec2(.19,.08)*t)/1.13+c.xy*.018);
  vec2 slope=a.xy+.66*(b.xy*turn)+.46*c.xy+.28*(d.xy*turn);
  slope*=.21+.18*sea+.29*breeze;
  // Visual wake only: attenuate behind a moving surface craft, not submarines at depth.
  float speed=length(vessel.zw);
  vec2 aft=-vessel.zw/max(.001,speed);
  vec2 delta=p-vessel.xy;
  float along=dot(delta,aft);
  float across=dot(delta,vec2(-aft.y,aft.x));
  float crest=abs(across)-.34*along-.33+.21*b.z;
  float wake=smoothstep(.12,2.6,speed)*smoothstep(0.,.85,along)*(1.-smoothstep(1.,4.+2.*speed,along));
  float curl=wake*exp(-abs(crest)*2.);
  slope+=vec2(-aft.y,aft.x)*sign(across)*curl*.32*cos(12.*crest-t*3.);
  vec3 N=normalize(vec3(slope.x,1.,slope.y));
  float mu=clamp(abs(dot(N,V)),0.,1.);
  float fresnel=.0204+.9796*pow(1.-mu,5.);
  vec3 color;
  float alpha=1.;
  if(!gl_FrontFacing){
    // Snell window: outside the critical angle the surface reflects deep water.
    vec3 transmitted=refract(-V,-N,1.333);
    float windowLight=smoothstep(.655,.71,mu);
    color=mix(vec3(.009,.087,.103)*(1.+a.z*.4),skyColor(transmitted)*vec3(.54,.86,.93),windowLight);
    alpha=1.-.24*windowLight;
  }else{
    float shadow=getShadowMask();
    float shore=1.-smoothstep(.64,1.,abs(layoutUV.x)*mix(80./30.,120./50.,sea));
    vec3 deep=mix(vec3(.014,.086,.073),vec3(.004,.065,.116),sea);
    vec3 shallow=mix(vec3(.103,.25,.156),vec3(.018,.242,.24),sea);
    vec3 scatter=mix(shallow,deep,shore)*(1.+.32*a.z+.12*b.z);
    vec3 R=reflect(-V,N);
    vec3 reflected=skyColor(R);
    if(reflectedScene){
      vec4 clip=mirrorVP*vec4(point,1.);
      vec2 uv=.5+.5*clip.xy/max(.001,clip.w);
      uv+=slope*vec2(.16,.31)*smoothstep(.1,3.,length(cameraPosition-point));
      float border=min(min(uv.x,uv.y),min(1.-uv.x,1.-uv.y));
      reflected=mix(reflected,texture2D(mirror,clamp(uv,.001,.999)).rgb,smoothstep(0.,.06,border));
    }
    vec3 sun=vec3(0.);
    float daylight=1.;
    #if NUM_DIR_LIGHTS > 0
      vec3 L=inverseTransformDirection(directionalLights[0].direction,viewMatrix);
      float spec=max(0.,dot(R,L));
      sun=directionalLights[0].color*shadow*(18.*pow(spec,720.)+.36*pow(spec,55.));
      daylight=min(1.2,directionalLights[0].color.r*.5);
    #endif
    color=mix(scatter*(.48+.52*shadow),reflected,fresnel)+sun;
    float dist=contacts(authored);
    float froth=1.-smoothstep(.025,.24+.16*sea+.12*breeze,dist);
    float foam=froth*smoothstep(-.32,.35,.9*c.z+d.z+.42*b.z+.16*froth);
    foam=max(foam,(curl+.4*wake*exp(-abs(across)*1.6))*smoothstep(-.28,.28,c.z+d.z));
    color=mix(color,vec3(.69,.82,.82)*(.5+.5*shadow),foam*(.42+.52*sea));
    color*=daylight;
    alpha=mix(.8,.968,shore)+.19*fresnel+.12*foam;
  }
  gl_FragColor=vec4(color,min(alpha,1.));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

function createWater(surface:T.Mesh) {
  const waves=spectrum();
  const material=new T.ShaderMaterial({
    uniforms:{...T.UniformsUtils.merge([T.UniformsLib.fog,T.UniformsLib.lights]),
      vessel:{value:new T.Vector4(0,0,0,0)},mirror:{value:null},mirrorVP:{value:new T.Matrix4()},reflectedScene:{value:false},
      waves:{value:waves},panorama:{value:null},hasSky:{value:false},
      clockTime:{value:0},drift:{value:0},sea:{value:0},breeze:{value:0}},
    vertexShader,fragmentShader,lights:true,fog:true,
    transparent:true,depthWrite:false,side:T.DoubleSide,forceSinglePass:true,
  });
  // The panorama belongs to try-mode. Only the generated tile is ours.
  material.addEventListener('dispose',()=>waves.dispose());
  for(const old of [surface.material].flat()) {
    if(old instanceof T.MeshStandardMaterial) {old.normalMap?.dispose();old.map?.dispose();}
    old.dispose();
  }
  surface.receiveShadow=true;
  surface.material=material;
  return material;
}

export function updateWater(surface:T.Mesh,time:number,wind:number,ocean:boolean,sky?:T.Texture,craft?:{x:number;z:number;vx:number;vz:number}) {
  const mat=surface.material instanceof T.ShaderMaterial && surface.material.fragmentShader===fragmentShader
    ?surface.material:createWater(surface);
  const u=mat.uniforms;
  u.vessel.value.set(craft?.x??0,craft?.z??0,craft?.vx??0,craft?.vz??0);
  u.drift.value=time<u.clockTime.value?0:u.drift.value+(time-u.clockTime.value)*wind*.028;
  u.clockTime.value=time;
  u.breeze.value=Math.min(1,Math.abs(wind)/25);
  u.sea.value=ocean?1:0;
  u.panorama.value=sky??null;
  u.hasSky.value=!!sky?.image;
}

// The reflected pass uses the real CAD and shoreline. Clip submerged fragments
// at the mean waterline and reuse the sun's shadow map from the main view.
export function waterMirror(renderer:T.WebGLRenderer) {
  const target=new T.WebGLRenderTarget(768,432,{
    type:renderer.extensions.has('EXT_color_buffer_float')?T.HalfFloatType:T.UnsignedByteType,
  });
  const mirror=new T.PerspectiveCamera(), look=new T.Vector3();
  const clip=new T.Plane(new T.Vector3(0,1,0),0);
  return {
    render(scene:T.Scene,camera:T.PerspectiveCamera,surface:T.Mesh){
      if (!(surface.material instanceof T.ShaderMaterial)) return;
      const y=surface.position.y, u=surface.material.uniforms;
      mirror.copy(camera);
      mirror.position.y=2*y-camera.position.y;
      camera.getWorldDirection(look);look.y*=-1;
      mirror.up.set(0,1,0).applyQuaternion(camera.quaternion);mirror.up.y*=-1;
      mirror.lookAt(look.add(mirror.position));
      mirror.clearViewOffset();mirror.fov+=10;
      mirror.updateProjectionMatrix();mirror.updateMatrixWorld();
      u.mirrorVP.value.multiplyMatrices(mirror.projectionMatrix,mirror.matrixWorldInverse);
      clip.constant=-y;
      const planes=renderer.clippingPlanes, shadows=renderer.shadowMap.autoUpdate;
      const previous=renderer.getRenderTarget();
      try {
        surface.visible=false;
        renderer.shadowMap.autoUpdate=false;
        renderer.clippingPlanes=[clip];
        renderer.setRenderTarget(target);
        renderer.render(scene,mirror);
        u.mirror.value=target.texture;u.reflectedScene.value=true;
      } finally {
        renderer.setRenderTarget(previous);
        renderer.clippingPlanes=planes;
        renderer.shadowMap.autoUpdate=shadows;
        surface.visible=true;
      }
    },
    dispose(){target.dispose();},
  };
}
