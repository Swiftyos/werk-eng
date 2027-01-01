import * as T from 'three';

type Cell = [number, number];
type Batch = [T.Matrix4, number][];
type MineMaterial='wood'|'steel'|'rock'|'fabric'|'plastic';
export const mineHeight=42;
type Solid = (x:number,y:number,z:number,w:number,h:number,d:number,color:number,material:MineMaterial)=>void;

// Survey centre lines, in 8 m bays. Each drift is also a continuous utility run.
const drifts: Cell[][] = [
  [[0,-6],[0,6]],
  [[0,-6],[-4,-6],[-4,-2],[4,-2],[4,2],[0,2]],
  [[0,-6],[2,-6],[2,-8]],
  [[4,-2],[4,-5]],
  [[0,2],[-3,2],[-3,6],[0,6],[3,6],[3,4],[5,4]],
  [[-3,4],[-5,4]],
  [[0,6],[0,8]],
];
const iron=0x30383c, zinc=0x9da6a5, ochre=0xe19c22, rust=0x99482c, teal=0x1e878d;
const hot=0xffe1a0, cool=0x95edff, red=0xe32c1a;

export function mine(group:T.Group, box:Solid, rubble?:(x:number,y:number,z:number,w:number,h:number,d:number)=>void) {
  let seed=9227;
  const random=()=> (seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296;
  const trim:Batch=[], glow:Batch=[], spill:Batch=[], tubes:Batch=[], stones:Batch=[];
  function part(batch:Batch,x:number,y:number,z:number,w:number,h:number,d:number,color:number,rx=0,ry=0,rz=0) {
    const m=new T.Matrix4().makeRotationFromEuler(new T.Euler(rx,ry,rz,'YXZ'));
    batch.push([m.scale(new T.Vector3(w,h,d)).setPosition(x,y,z),color]);
  }
  const ledges:Batch=[];
  const open=new Set<number>();
  const key=(i:number,j:number)=>i+32*j;
  for(const path of drifts) for(let k=1;k<path.length;k++) {
    const [a,b]=path[k-1], [c,d]=path[k];
    const length=Math.abs(c-a)+Math.abs(d-b);
    for(let l=0;l<=length;l++) open.add(key(a+Math.sign(c-a)*l,b+Math.sign(d-b)*l));
  }
  // Heights in metres. Leave an intact rock sill between the haulage level
  // and the ventilation crosscut. Both routes connect the same two stopes.
  const heights=new Map<number,number>();
  function hall(i:number,j:number,rows:number[][]) {
    rows.forEach((row,v)=>row.forEach((h,u)=>{
      if(!h) return;
      const cell=key(i+u,j+v);open.add(cell);heights.set(cell,h);
    }));
  }
  hall(-1,-3,[[14,21,12],[24,32,26],[18,30,23],[11,26,16]]);
  hall(3,-3,[[18,29,16],[28,42,26],[16,36,18]]);
  hall(-4,3,[[9,16,0],[15,21,13],[9,15,10]]);
  hall(-5,-6,[[10,14,9],[0,11,0]]);
  const upper=key(2,-2);
  const heightAt=(i:number,j:number)=>heights.get(key(i,j))??(open.has(key(i,j))?6:0);
  // Cover the complement with disjoint large solids, not hundreds of separate colliders.
  const filled=new Set(open);
  for(let j=-9;j<=9;j++) for(let i=-6;i<=6;i++) {
    if(filled.has(key(i,j))) continue;
    let end=i+1, stop=j+1;
    while(end<=6 && !filled.has(key(end,j))) end++;
    rows: while(stop<=9) {
      for(let u=i;u<end;u++) if(filled.has(key(u,stop))) break rows;
      stop++;
    }
    for(let u=i;u<end;u++) for(let v=j;v<stop;v++) filled.add(key(u,v));
    const x0=Math.max(-48,i*8-4), x1=Math.min(48,end*8-4);
    const z0=Math.max(-72,j*8-4), z1=Math.min(72,stop*8-4);
    box((x0+x1)/2,mineHeight/2,(z0+z1)/2,x1-x0,mineHeight,z1-z0,0x443e37,'rock');
  }

  // Skin only the cut faces. Pin panel edges close to the collision surface and
  // darken the toe and crown. Tilt the bedding independently of the bay seams.
  const positions:number[]=[],uv:number[]=[],colors:number[]=[],faces:number[]=[];
  function cut(x:number,z:number,dx:number,dz:number,base:number,top:number) {
    const rows=Math.ceil((top-base)/.6);
    const start=positions.length/3;
    for(let row=0;row<=rows;row++) for(let col=0;col<=14;col++) {
      const edge=col===0 || col===14;
      const u=8*(col/14-.5)+(edge?0:(random()-.5)*.38);
      const y=base+(top-base)*row/rows+(row===0||row===rows?0:(random()-.5)*.32);
      const seam=Math.sin((x+z+u)*.47+y*2.6);
      const relief=edge ? .014:.04+random()*.18+.06*(1+seam)+.2*Math.abs(2*row/rows-1)**5+.37*Math.sin(.44*y+u*.38)**4;
      positions.push(x+(4-relief)*dx-u*dz,y,z+(4-relief)*dz+u*dx);
      uv.push((z*dx-x*dz+u)*.23,y*.23+u*.018);
      const value=(.77+random()*.48+.13*seam)*(row===0 || row===rows ? .42:1);
      colors.push(value*1.13,value,value*(z>0?1.11:.83));
      if(row && col) {
        const n=start+row*15+col;
        faces.push(n-16,n-15,n,n-16,n,n-1);
      }
    }
    if(base>0) return;
    for(let k=0;k<19;k++) {
      const u=random()*8-4, r=.05+random()**3*.46, v=3.9-r-random()*.53;
      part(stones,x+dx*v-dz*u,r*.16,z+dz*v+dx*u,r,r*.68,r*1.35,k%2?0x736457:0x535251,random(),u);
    }
  }

  // Backlit, four-sided bay locators. Mesh segments stay legible without a font atlas.
  function locator(x:number,z:number,id:number,color:number) {
    box(x,4.73,z,1.3,1.08,1.3,iron,'steel');
    const segments=['abcdef','bc','abdeg','abcdg','bcfg','acdfg','acdefg','abc','abcdefg','abcdfg'];
    for(const [dx,dz] of directions) {
      for(const side of [-1,1]) {
        const digit=side<0?Math.floor(id/10):id%10;
        for(const s of segments[digit]) {
          const horizontal='adg'.includes(s);
          const u=side*.29+('bc'.includes(s) ? .18:'ef'.includes(s)?-.18:0);
          const y=4.7+(s==='a' ? .35:s==='d'?-.35:s==='g'?0:'bf'.includes(s) ? .175:-.175);
          const w=horizontal ? .35:.065;
          part(glow,x+dx*.66+dz*u,y,z+dz*.66-dx*u,dx ? .025:w,horizontal ? .065:.32,dz ? .025:w,color);
        }
      }
      part(glow,x+dx*.66,5.19,z+dz*.66,dx ? .025:1.25,.055,dz ? .025:1.25,color);
    }
  }
  const directions:Cell[]=[[1,0],[-1,0],[0,1],[0,-1]];
  const junctions=[[0,-48],[0,-16],[32,-16],[0,16],[-24,32],[0,48]];
  // The bottom of each cap doubles as the local ceiling for rays and contact.
  function cap(x:number,z:number,lo:number,hi:number) {
    if(hi<=lo) return;
    box(x,(lo+hi)/2,z,8,hi-lo,8,0x564c40,'rock');
    const start=positions.length/3;
    for(let r=0;r<=12;r++) for(let c=0;c<=12;c++) {
      const u=x+c*2/3-4,v=z+r*2/3-4;
      const edge=c===0||r===0||c===12||r===12;
      positions.push(u,lo-.025-(edge?0:random()*.24),v);uv.push(u*.22,v*.22);
      const shade=.42+random()*.38;colors.push(shade,shade,shade);
      const n=start+r*13+c;
      if(r&&c) faces.push(n-14,n-13,n,n-14,n,n-1);
    }
  }
  for(let j=-8;j<=8;j++) for(let i=-5;i<=5;i++) {
    if(!open.has(key(i,j))) continue;
    const x=i*8,z=j*8,color=j<1?hot:cool;
    const walls=directions.filter(([dx,dz])=>!open.has(key(i+dx,j+dz)));
    const cell=key(i,j),h=heightAt(i,j);
    if(cell===upper) {cap(x,z,6,14);cap(x,z,22,mineHeight);}
    else cap(x,z,h,mineHeight);
    for(const [dx,dz] of directions) {
      const side=heightAt(i+dx,j+dz);
      if(h>side && h>6) {
        // Broken brows along the lip of a bench, with smaller fragments at its toe.
        // Keep the marked upper crossing and the clear air column free.
        if(key(i+dx,j+dz)!==upper) for(let n=0;n<10;n++) {
          const u=n*.8-3.6+(random()-.5)*.6;
          const r=.58+random()*.85;
          const y=side>0?side+.32:0;
          part(ledges,x+dx*4-dz*u,y,z+dz*4+dx*u,1.75*r,1.16*r,1.49*r,0x92877a,random()*.4,random()*6);
          if(side>0) part(ledges,x+dx*4-dz*u,h-.18,z+dz*4+dx*u,r*2,r*1.5,r*1.7,0x746d61,random(),random()*6);
        }
      }
      if(h>side) {
        if(key(i+dx,j+dz)===upper) {
          cut(x,z,dx,dz,6,14); if(h>22) cut(x,z,dx,dz,22,h);
        } else cut(x,z,dx,dz,side,h);
      }
      if(cell===upper&&dz) cut(x,z,dx,dz,14,22);
    }
    const id=junctions.findIndex(([a,b])=>x===a&&z===b);
    if(id>=0) {
      // Suspend signs off-axis so the central lift column stays open.
      const offset=h>6?5:0;
      const anchor=offset?heightAt(i+1,j+1):h;
      locator(x+offset,z+offset,id+1,color);
      for(const k of [-1,1]) part(tubes,x+offset+k*.42,(anchor+5.27)/2,z+offset,.046,anchor-5.27,.046,iron);
    }
    if(h>6) continue;
    if(walls.length!==2 || walls[0][0]!==-walls[1][0] || (i===0 && j===0)) continue;
    const across=walls[0][0]===1;
    const span=(u:number)=>across?[u,0]:[0,u];
    const angle=across?0:Math.PI/2;
    for(const offset of [-2.45,-2.12]) {
      const [p,q]=span(offset);
      part(tubes,x+p,5.55,z+q,.19,8,.19,rust,across?Math.PI/2:0,0,across?0:Math.PI/2);
      for(const end of [-3,0,3]) part(tubes,x+p+(across?0:end),5.55,z+q+(across?end:0),.26,.12,.26,zinc,across?Math.PI/2:0,0,across?0:Math.PI/2);
    }
    const timber=j>1;
    const material=timber?'wood':'steel', tint=timber?0x855638:0x594a40;
    box(x,5.12,z,across?7.5:.34,.32,across ? .34:7.5,tint,material);
    for(const side of [-1,1]) {
      const [a,b]=span(side*3.32);
      box(x+a,2.48,z+b,.34,4.96,.34,tint,material);
      for(const y of [.24,1.33,1.56,4.48]) part(trim,x+a,y,z+b,.38,y<1 ? .48:.13,.38,y<1||y>4?iron:ochre);
      const [p,q]=span(side*2.91);
      part(trim,x+p,4.6,z+q,.21,1.21,.24,tint,0,angle,(across?1:-1)*side*.8);
    }
    const [a,b]=span((i+j)%2?1.83:-1.83);
    part(trim,x+a,4.84,z+b,1.67,.23,.43,iron,0,angle);
    part(glow,x+a,4.67,z+b,1.47,.14,.25,color,0,angle);
    part(spill,x+a,.005,z+b,2.97,4,1,color,-Math.PI/2,angle);
    for(const y of [-.62,0,.62]) {
      const [p,q]=span(y);
      part(trim,x+a+p,4.67,z+b+q,.035,.16,.29,zinc,0,angle);
    }
  }

  // Fallen slabs and talus taper into the passage. Each slab has a solid
  // core; the smaller scatter is decorative and never closes the centreline.
  for(const [x,z,side,depth,peak] of [[-11,-12,1,8,8],[11,-5,-1,6,4],[43,-21,-1,8,13],[-35,26,1,7,7],[3.8,26,-1,2.5,3.9],[-28.2,-33,-1,2.4,3.5]]) {
    for(let j=0;j<220;j++) {
      const t=random(),r=(.04+random()**3*.49)*(1-t*.69);
      const a=x+side*(depth*random()+t*.9), b=z+(random()-.5)*(5.6+t*4);
      part(stones,a,.12*r,b,r,r*.72,r*1.3,j%2?0x65584d:0x867764,j,t*6);
    }
    for(let n=0;n<4;n++) for(let m=-1;m<=1;m++) {
      const w=depth/4, a=x+side*(n+.5)*w, b=z+m*1.66;
      const h=peak*(1-n*.21)*(m===0?1:.55+random()*.33);
      box(a,h*.5,b,w,h,1.66,0x504b47,'rock');
      if(rubble) rubble(a,-.09,b,w*1.22,h+.18,2.2);
      for(let j=0;j<14;j++) {
        const r=.14+random()*.53;
        part(stones,a+random()*w-w/2,h-.09,b+random()*1.6-.8,r,r*.8,r*1.43,j,n+j);
      }
    }
  }
  // Elevated maintenance decks on the sides of three extraction chambers.
  for(const [x,z,y,span] of [[-9,-10,12,24],[9,-7,8,12],[40,-16,17,20],[-31,32,7,16]]) {
    box(x,y,z,2.3,.33,span,iron,'steel');
    for(const side of [-1,1]) {
      const u=x+side*1.06;
      for(const v of [.61,1.21]) box(u,y+v,z,.07,.07,span,ochre,'steel');
      for(let t=-span/2;t<=span/2;t+=2) {
        part(trim,u,y+.66,z+t,.09,1.3,.09,ochre);
        if((t+span/2)%4) continue;
        if(Math.abs(z+t-32)>1.5 && Math.abs(z+t+16)>1.5) box(u,y/2,z+t,.26,y,.26,iron,'steel');
        part(glow,u,y-.24,z+t,.28,.15,1.2,hot);
      }
    }
  }
  // Cyan threshold stripes identify the upper ventilation crossing at 14–22 m.
  for(const x of [12,20]) {
    for(const z of [-19.85,-12.15]) {
      part(trim,x,18,z,.36,8,.29,iron);
      for(let i=0;i<4;i++) part(glow,x,15+i*2,z,.42,.33,.34,cool);
    }
    part(glow,x,21.7,-16,.29,.15,7.8,cool);
  }
  // Narrow-gauge haul road; sleepers and flangeways are embedded in the gravel.
  for(let z=-50;z<=50;z+=.84) {
    part(trim,0,.006,z,1.91,.014,.18,random()<.5?0x674935:0x523f34);
    for(const x of [-.68,-.5,.5,.68]) part(trim,x,.023,z,.062,.032,.068,iron);
    for(let n=0;n<115;n++) {
      const x=(random()-.5)*2.6,r=.026+random()*.066;
      if(Math.abs(Math.abs(x)-.59)<.079) continue;
      part(stones,x,.002,z+random()*.84,r,r*.48,r*1.4,n%3?0x665b51:0x988b7a,random()*.3,random()*6);
    }
  }
  for(const x of [-.59,.59]) {
    part(trim,x,.019,0,.08,.025,101,iron);
    part(trim,x,.033,0,.049,.007,101,zinc);
  }
  for(const z of [42,45]) {
    box(0,.82,z,1.64,1.06,2.38,rust,'steel');
    for(const side of [-1,1]) {
      for(const axle of [-.76,.76]) {
        part(tubes,side*.59,.28,z+axle,.52,.17,.52,iron,0,0,Math.PI/2);
        part(trim,side*.83,.88,z+axle,.074,.97,.08,iron);
      }
      part(trim,side*.83,1.35,z,.1,.12,2.43,ochre);
    }
    for(let n=0;n<32;n++) part(stones,random()*1.12-.56,1.35,z+random()*1.78-.89,.51,.42,.57,n%2?iron:0x695f58,n,n);
  }

  // Exhaust gallery: recessed fan in a striped bulkhead, intake behind a grille.
  box(32,3,-43.36,7.98,6,1.26,teal,'steel');
  for(const [d,z,c] of [[4.85,-42.61,ochre],[4.56,-42.5,iron],[1,-42.27,zinc]]) {
    part(tubes,32,3,z,d,.16,d,c,Math.PI/2);
  }
  for(let k=0;k<9;k++) {
    const a=k*Math.PI*2/9;
    part(trim,32-1.34*Math.sin(a),3+1.34*Math.cos(a),-42.36,.57,1.63,.12,0x697b7f,0,0,a+.24);
  }
  for(let k=-10;k<=10;k++) part(trim,32+k*.21,3,-42.16,.028,2*Math.sqrt(5.32-(k*.21)**2),.05,iron);
  for(const x of [28.97,35.03]) for(let k=0;k<10;k++) part(trim,x,.33+k*.59,-42.66,.74,.39,.09,k%2?ochre:iron,0,0,.42);

  // Emergency refuge and luminous cross at the western turn.
  box(-32,1.51,-50.45,5.63,3.02,2.26,0x16624e,'steel');
  box(-33,1.22,-49.24,1.31,2.44,.15,zinc,'steel');
  part(trim,-33,1.79,-49.15,.9,.72,.04,iron);
  part(trim,-32.56,1.04,-49.11,.1,.36,.14,ochre);
  for(const w of [.3,1.46]) part(glow,-30.81,1.73,-49.29,w,1.76-w,.1,0xbbffcc);
  part(glow,-32,3.12,-50.43,5.6,.18,2.25,0x37ffa3);

  // A fall of ground barricaded at the end of the southern drive.
  for(const x of [-2.62,0,2.62]) {
    const h=2.4+random()*1.6;
    box(x,h/2,66.5,2.58,h,3,0x504031,'rock');
    for(let k=0;k<26;k++) part(stones,x+random()*2-1,random()*h,65.04,1.36,1.38,1.5,k%2?0x806f59:0x625850,k,k);
  }
  for(const x of [-2.5,2.5]) {
    box(x,.83,63,.18,1.66,.18,iron,'steel');
    part(glow,x,1.77,63,.19,.22,.19,red);
  }
  box(0,1.18,63,5.6,.41,.09,ochre,'wood');
  for(let k=-6;k<=6;k++) part(trim,k*.4,1.18,62.94,.19,.43,.04,iron,0,0,-.42);

  // Search targets: survey pack, fire bottle and portable UHF set.
  box(17.4,.42,-65,.65,.84,.46,0xec6017,'fabric');
  for(const y of [.24,.64]) part(trim,17.4,y,-65,.67,.086,.5,zinc);
  part(trim,17.4,.39,-64.72,.48,.28,.13,iron);
  part(trim,17.4,.86,-65,.28,.09,.11,iron);
  box(-41,.45,33.3,.24,.9,.24,red,'steel');
  part(tubes,-41,.43,33.3,.37,.84,.37,red);
  part(tubes,-41,.56,33.3,.38,.28,.38,0xfff7dd);
  part(trim,-41,.95,33.3,.15,.09,.42,iron);
  part(trim,-40.78,.66,33.3,.05,.61,.05,iron);
  box(41,.48,32,.99,.96,1.38,0x926f48,'wood');
  box(41,1.17,32,.22,.42,.33,iron,'plastic');
  part(glow,40.881,1.27,32,.02,.1,.21,0x68ffac);
  part(tubes,41,1.64,32.11,.036,.56,.036,iron);
  for(let k=0;k<4;k++) part(trim,40.88,1.04+.04*k,32,.03,.015,.22,zinc);

  const rock=new T.BufferGeometry();
  for(const [name,array,size] of [['position',positions,3],['uv',uv,2],['color',colors,3]] as const) {
    rock.setAttribute(name,new T.Float32BufferAttribute(array,size));
  }
  rock.setIndex(faces);
  rock.computeVertexNormals();
  function texture(normal:boolean) {
    const url=new URL('../../vendor/try-maps/rock_wall_02'+(normal?'_n':'')+'.jpg',import.meta.url);
    const map=new T.TextureLoader().load(url.href);
    map.wrapS=map.wrapT=T.RepeatWrapping;
    if(!normal) map.colorSpace=T.SRGBColorSpace;
    map.anisotropy=4;
    return map;
  }
  const skin=new T.Mesh(rock,new T.MeshStandardMaterial({vertexColors:true,roughness:.94,
    map:texture(false),normalMap:texture(true),normalScale:new T.Vector2(.8,.8)}));
  skin.name='Survey · blasted rock';
  skin.receiveShadow=true;
  group.add(skin);
  function batch(items:Batch,geo:T.BufferGeometry,name:string) {
    const material=items===ledges ? new T.MeshStandardMaterial({map:skin.material.map,normalMap:skin.material.normalMap,roughness:.94}) :
      items===spill ? new T.MeshBasicMaterial({vertexColors:true,transparent:true,
      depthWrite:false,blending:T.AdditiveBlending,opacity:.18}) :
      items===glow ? new T.MeshBasicMaterial() : new T.MeshStandardMaterial({roughness:.8});
    const mesh=new T.InstancedMesh(geo,material,items.length);
    mesh.name=name;
    items.forEach(([m,c],i)=>{mesh.setMatrixAt(i,m);mesh.setColorAt(i,new T.Color(c));});
    mesh.receiveShadow=items!==glow && items!==spill;
    group.add(mesh);
  }
  // One additive draw for all the pools of light, not a shader light per bay.
  const pool=new T.CircleGeometry(1,28);
  const fade=new T.BufferAttribute(new Float32Array(pool.attributes.position.count*3),3);
  fade.setXYZ(0,1,1,1);
  pool.setAttribute('color',fade);
  batch(spill,pool,'Survey · lamp pools');
  batch(trim,new T.BoxGeometry(),'Survey · fittings');
  batch(glow,new T.BoxGeometry(),'Survey · wayfinding');
  batch(tubes,new T.CylinderGeometry(.5,.5,1,16),'Survey · services');
  const shard=new T.DodecahedronGeometry(.5,1);
  const vertices=shard.attributes.position;
  for(let i=0;i<vertices.count;i++) {
    const x=vertices.getX(i),y=vertices.getY(i),z=vertices.getZ(i);
    const scale=1+.17*Math.sin(x*31+z*11)+.13*Math.cos(y*18-x*9);
    vertices.setXYZ(i,x*scale,y*scale,z*scale);
  }
  shard.computeVertexNormals();
  batch(ledges,shard,'Survey · fractured edges');
  batch(stones,new T.DodecahedronGeometry(.5),'Survey · spoil');
}
