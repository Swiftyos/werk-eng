import * as THREE from 'three';

// Soft contact footprints for static scenery only. The depth buffer clips these
// against furniture; they never write depth or participate in the shadow pass.
export function indoorLight(group: THREE.Group) {
  const contacts: number[] = [], lights: number[] = [];
  const corners = [[-1,-1],[-1,1],[1,1],[-1,-1],[1,1],[1,-1]];
  function shade(x:number, y:number, z:number, width:number, depth:number, blur:number, opacity=.52) {
    for (const [a,b] of corners) {
      const u = a*(width*.5+blur), v = b*(depth*.5+blur);
      contacts.push(x+u,y+.001,z+v,u,v,width*.5,depth*.5,blur,opacity);
    }
  }
  function foot(x:number,z:number,w:number,d:number,spread:number,y=0) {
    shade(x,y,z,w,d,spread,.34);
    shade(x,y,z,w,d,Math.min(.13,spread*.28),.54);
  }
  // A single batch for lens scatter at the diffuser and diffuse spill on the
  // floor. Billboards stay at the fixture depth so walls occlude them.
  function glow(x:number,y:number,z:number,r:number,color:number,strength:number,depth=0) {
    const tint = new THREE.Color(color).multiplyScalar(strength);
    for (const [a,b] of corners) {
      lights.push(x+(depth?a*r:0),y,z+b*depth,a,b,tint.r,tint.g,tint.b,depth?0:r);
    }
  }
  function finish() {
    for (const data of [contacts,lights]) {
      if (!data.length) continue;
      const lit = data===lights;
      const geometry = new THREE.BufferGeometry();
      const buffer = new THREE.InterleavedBuffer(new Float32Array(data),9);
      geometry.setAttribute('position',new THREE.InterleavedBufferAttribute(buffer,3,0));
      geometry.setAttribute('uv',new THREE.InterleavedBufferAttribute(buffer,2,3));
      geometry.setAttribute('params',new THREE.InterleavedBufferAttribute(buffer,4,5));
      const material = new THREE.ShaderMaterial({
        transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1,polygonOffsetUnits:-1,
        blending:lit ? THREE.AdditiveBlending : THREE.NormalBlending,
        vertexShader:`
          attribute vec4 params;
          varying vec4 p;
          varying vec2 st;
          void main() {
            p=params; st=uv;
            vec4 eye=modelViewMatrix*vec4(position,1.);
            ${lit ? 'eye.xy+=vec2(uv.x,-uv.y)*p.w*length(modelViewMatrix[1].xyz);' : ''}
            gl_Position=projectionMatrix*eye;
          }`,
        fragmentShader:`
          varying vec4 p;
          varying vec2 st;
          void main() {
            ${lit ? `float t=max(0.,1.-dot(st,st));
              float falloff=p.w>0.?t*t*exp(-5.*length(st)):t*t*t;
              gl_FragColor=vec4(p.rgb,falloff);` :
            `vec2 q=abs(st)-p.xy;
              float d=length(max(q,0.))+min(max(q.x,q.y),0.);
              gl_FragColor=vec4(.018,.023,.033,p.w*(1.-smoothstep(-.24*p.z,p.z,d)));`}
          }`,
      });
      const mesh = new THREE.Mesh(geometry,material);
      mesh.name = lit ? 'Practical light spill' : 'Room contact shadows';
      mesh.renderOrder = lit ? -2 : -1;
      group.add(mesh);
    }
  }
  return {foot,shade,glow,finish};
}
