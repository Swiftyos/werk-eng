import * as THREE from 'three';

// Metres, inside try-world's scaled detail group. Only structural members go
// through box; the fittings, paint and cladding are decorative instances.
export function inspection(group: THREE.Group, box: (x:number,y:number,z:number,w:number,h:number,d:number,color:number,material:any)=>void) {
  const iron = 0x35434a, blue = 0x325b67, zinc = 0x99a5a5, cream = 0xe2dfce;
  const safety = 0xe9a32a, rust = 0x97462e, teal = 0x267573, red = 0xc44228;
  const sides = [-1, 1];
  type Batch = [THREE.Matrix4, number][];
  const trim: Batch = [], pipes: Batch = [], shells: Batch = [], heads: Batch = [], lamps: Batch = [];
  function put(batch: Batch, x:number,y:number,z:number,w:number,h:number,d:number,color:number, turn = 0, roll = 0) {
    const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(0,turn,roll,'YXZ'));
    batch.push([new THREE.Matrix4().compose(new THREE.Vector3(x,y,z),rotation,new THREE.Vector3(w,h,d)),color]);
  }
  function tube(x:number,y:number,z:number,diameter:number,length:number,color:number, horizontal = false) {
    put(diameter > 1 ? shells : pipes,x,y,z,diameter,length,diameter,color,0,horizontal ? Math.PI/2 : 0);
  }
  // A single atlas keeps the bidirectional placards legible at approach range.
  const signs: THREE.BufferGeometry[] = [];
  const atlas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
  if (atlas) { atlas.width = 512; atlas.height = 768; }
  const ctx = atlas?.getContext('2d');
  function tag(i:number, x:number, y:number, z:number, depth:number, instruction:string) {
    box(x,y,z,2.7,.7,depth,iron,'steel');
    if (!ctx) return;
    const top = i * 128;
    ctx.fillStyle = '#172932'; ctx.fillRect(0,top,512,128);
    ctx.fillStyle = '#ffbf39'; ctx.fillRect(0,top,146,128);
    ctx.fillStyle = '#172932'; ctx.font = 'bold 100px sans-serif'; ctx.fillText(`0${i+1}`,12,top+100);
    ctx.fillStyle = '#fff6df'; ctx.font = 'bold 60px sans-serif'; ctx.fillText(instruction,173,top+69,315);
    ctx.font = 'bold 29px monospace'; ctx.fillText(`INSPECT  /  ${['DECK','FLOW','VENT','PUMP','RAIL','RETURN'][i]}`,176,top+108);
    for (const s of sides) {
      const face = new THREE.PlaneGeometry(2.64,.66);
      const uv = face.getAttribute('uv');
      for (let j=0;j<4;j++) uv.setY(j,1-(i+1-uv.getY(j))/6);
      face.rotateY(s>0 ? 0 : Math.PI).translate(x,y,z+s*(depth/2+.008));
      signs.push(face);
    }
  }

  function vessel(x:number,z:number,r:number,h:number,k:number,coat:number,band:number) {
    const d = r*2;
    box(x,.17,z,d+.42,.34,d+.42,0x939188,'concrete');
    // Overlapping inscribed boxes track the round sides without invisible square corners.
    for (let j=1;j<=5;j++) {
      const angle = Math.PI*j/12;
      box(x,.34+h/2,z,d*Math.sin(angle),h,d*Math.cos(angle),iron,'steel');
    }
    tube(x,h/2+.34,z,d,h,coat);
    put(heads,x,h+.34,z,d,1.6,d,zinc);
    box(x,h+.6,z,r,.65,r,iron,'steel');
    tube(x,h+1.15,z,.78,.54,iron);
    tube(x,h+1.43,z,.93,.09,band);
    for (const y of [.51,h*.38,h*.7,h+.26]) tube(x,y,z,d+.055,.085,y<1 ? rust : zinc);
    tube(x,h-.53,z,d+.03,.83,band);
    // Seams, anchor shoes, and irregular oxide trails below the welds.
    for (let j=0;j<18;j++) {
      const a = Math.PI*j/9, u = Math.sin(a), v = Math.cos(a);
      const length = .16 + ((j*13+Math.round(h))%7)*.105;
      put(trim,x+r*u,h*.38-length/2,z+r*v,.038,length,.024,j%3 ? 0xa78768 : rust,a);
      if (j%2) continue;
      put(trim,x+(r+.05)*u,.5,z+(r+.05)*v,.23,.3,.24,iron,a);
      tube(x+(r+.14)*u,.67,z+(r+.14)*v,.077,.11,zinc);
      put(trim,x+r*u,h*.69,z+r*v,.024,h*.57,.026,zinc,a);
    }
    // Access ladder with caged upper section on the maintenance side.
    const lx = x+k*(r+.28);
    for (const s of sides) tube(lx,h/2+.8,z+s*.33,.07,h+.95,safety);
    for (let y=.53;y<h+.8;y+=.35) put(trim,lx,y,z,.043,.043,.67,zinc);
    for (let y=1;y<h;y+=2) for (const s of sides) tube(lx-k*.22,y,z+s*.33,.06,.45,iron,true);
    for (let y=2.5;y<h+1;y+=1.2) {
      for (const s of sides) put(trim,lx+k*.31,y,z+s*.4,.69,.055,.05,safety);
      put(trim,lx+k*.64,y,z,.05,.055,.84,safety);
    }
  }

  // Two out-and-back runs from the clear central apron. Each crossing spans
  // between real vessels; varying the offset and elevation leaves a slalom.
  const bays = [
    // centre x, z, crossing centre y, west/east shell heights
    [0,-8,5.6,10,13], [-3,-17,3.1,8,12], [2,-26,6.1,15,10],
    [3,10,2.1,11,8], [-2,21,6,14,12], [0,30,6.5,9,11],
  ];
  bays.forEach(([x,z,y,left,right],i)=>{
    const bridge = i===0 || i===4, under = i===0 || i===5;
    const half = [5,3.65,4,3.8,4.3,5.5][i];
    const band = [teal,blue,rust,teal,blue,rust][i];
    for (const k of sides) {
      const r = k===1 ? 2.35 : 2.85;
      const edge = x+k*half;
      vessel(edge+k*r,z,r,k===1 ? right : left,k,(i+k)%3 ? cream : 0xa5b8bb,band);
      const leg = edge-k*.48;
      box(leg,.3,z,.92,.6,1.45,0x878782,'concrete');
      box(leg,y/2,z,.36,y,.86,blue,'steel');
      for (const s of sides) {
        put(trim,leg,y/2,z+s*.44,.46,y,.08,iron);
        for (let j=0;j<5;j++) put(trim,leg,.82+j*.35,z+s*.49,.44,.16,.03,safety,0,k*.3);
      }
      // Flanged isolation valve with a spoked handwheel facing the approach.
      const valve = edge-k*1.42, vy = bridge ? y-.63 : y;
      for (const s of sides) tube(valve+s*.38,vy,z,.94,.12,zinc,true);
      tube(valve,vy,z,.83,.65,band,true);
      const face = z+(i<3 ? 1 : -1)*.65;
      put(trim,valve,vy,(face+z)/2,.1,.1,.67,iron);
      for (let j=0;j<12;j++) {
        const a = Math.PI*j/6;
        put(trim,valve+.31*Math.cos(a),vy+.31*Math.sin(a),face,.048,.18,.06,red,0,a);
        if (j<3) put(trim,valve,vy,face,.59,.035,.045,red,0,a);
      }
    }
    const span = 2*half+.5;
    const py = bridge ? y-.63 : y;
    box(x,py,z,span,.47,.47,blue,'steel');
    tube(x,py,z,.71,span,band,true);
    for (let j=-2;j<=2;j++) tube(x+j,py,z,.75,.08,j%2 ? rust : zinc,true);
    if (bridge) {
      box(x,y,z,span,.34,1.64,iron,'steel');
      for (let j=-half;j<half;j+=.22) put(trim,x+j,y+.18,z,.048,.04,1.57,zinc);
      for (const s of sides) {
        const f=z+s*.765;
        put(trim,x,y+.24,f,span,.16,.1,safety);
        for (let j=-4;j<=4;j++) tube(x+j*half/4,y+.74,f,.066,1.18,safety);
        for (const h of [.78,1.32]) tube(x,y+h,f,.071,span,safety,true);
        box(x,y+.79,f,span,.045,.045,safety,'steel');
        box(x,y+1.32,f,span,.05,.05,safety,'steel');
        put(lamps,x,y-.19,f,2.1,.045,.094,0xffefbf);
      }
    } else {
      for (const s of sides) {
        tube(x,y-.19,z+s*.55,.26,span,s>0 ? zinc : rust,true);
        box(x,y-.43,z+s*.55,span,.18,.18,iron,'steel');
      }
    }
    tag(i,x,y+(bridge ? .75 : 0),z,bridge ? 1.66 : .91,under ? 'UNDER' : 'OVER');
    // Edge stripes and transverse trench drain below each crossing.
    put(trim,x,.009,z,half*2,.009,.31,iron);
    for (let j=-half;j<half;j+=.14) put(trim,x+j,.016,z,.048,.008,.29,zinc);
    for (const k of sides) {
      put(trim,x+k*(half-1.08),.012,z,.114,.008,6.1,safety);
      for (const s of sides) for (let j=0;j<6;j++) {
        put(trim,x+k*(half-.48),.012,z+s*(1+j*.34),.84,.009,.13,safety,k*s*.47);
      }
    }
  });
  if (atlas && ctx) {
    const map = new THREE.CanvasTexture(atlas);
    map.colorSpace = THREE.SRGBColorSpace;
    const material = new THREE.MeshBasicMaterial({map});
    for (const face of signs) group.add(new THREE.Mesh(face,material));
  }
  function batch(items:Batch, geometry:THREE.BufferGeometry) {
    const lit = items!==lamps;
    const material = lit ? new THREE.MeshStandardMaterial({metalness:.24,roughness:.67}) : new THREE.MeshBasicMaterial();
    const mesh = new THREE.InstancedMesh(geometry,material,items.length);
    const tint = new THREE.Color();
    items.forEach(([matrix,color],i)=>{ mesh.setMatrixAt(i,matrix); mesh.setColorAt(i,tint.setHex(color)); });
    mesh.receiveShadow = lit;
    if (items===shells || items===heads) mesh.name='Scenery solids';
    group.add(mesh);
  }
  batch(trim,new THREE.BoxGeometry());
  batch(pipes,new THREE.CylinderGeometry(.5,.5,1,10));
  batch(shells,new THREE.CylinderGeometry(.5,.5,1,40));
  batch(heads,new THREE.SphereGeometry(.5,32,12));
  batch(lamps,new THREE.BoxGeometry());
}
