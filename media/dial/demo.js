initViewBar({});
const T=THREE, root=new T.Group(), tau=2*Math.PI;
let g;
function part(name){g=new T.Group();g.name=name;root.add(g)}
function mesh(geo,c,z,x=0,y=0){let m=new T.Mesh(geo,new T.MeshStandardMaterial({color:c,metalness:.23,roughness:.42}));m.position.set(x,y,z);g.add(m);return m}
function disc(r,z,h,c,top=r){mesh(new T.CylinderGeometry(top,r,h,96).rotateX(Math.PI/2),c,z)}
function marks(n,r,z,w,d,h,c,arc=tau,start=0){for(let i=0;i<n;i++){let a=start+i*arc/n;mesh(new T.BoxGeometry(w,d,h),c,z,-r*Math.sin(a),r*Math.cos(a)).rotation.z=a}}
const dark=0x20232c,black=0x10141b,grey=0x596173,white=0xebe6d8,orange=0xff501c,gold=0xfdb65b;
const kind=location.hash.slice(1), blue=0x316cff, mint=0x18ccaa;
function box(w,d,h,c,x=0,y=0,z=0){return mesh(new T.BoxGeometry(w,d,h),c,z,x,y)}
function wheel(x,y){part('Wheel '+x+' '+y);for(let [r,h,c] of [[61,45,black],[46,48,grey],[36,52,orange],[16,55,dark]])mesh(new T.CylinderGeometry(r,r,h,48).rotateZ(Math.PI/2),c,0,x,y);for(let i=0;i<24;i++){let a=i*tau/24;box(46,10,8,dark,x,y+61*Math.sin(a),61*Math.cos(a)).rotation.x=-a}}
if(kind==='rover'){
part('Frame');box(245,385,55,dark,0,0,26);box(249,365,26,orange,0,0,65);box(200,325,20,white,0,0,86);for(let i=-3;i<=3;i++)box(155,9,3,dark,0,90+i*14,97);
part('Vision');box(58,58,85,grey,0,-85,125);box(176,72,61,dark,0,-85,187);for(let x of [-54,54])for(let [r,d,c] of [[25,12,grey],[19,16,black],[12,17,mint]])mesh(new T.CylinderGeometry(r,r,d,40),c,187,x,-123);
for(let x of [-155,155])for(let y of [-140,0,140])wheel(x,y)
}else if(kind==='drone'){
part('Body');box(94,203,39,dark);box(98,164,24,white,0,0,28);box(46,170,26,blue,0,0,29);box(74,46,45,grey,0,-97,-17);mesh(new T.CylinderGeometry(18,18,23,48),black,-17,0,-123);
for(let x of [-153,153])for(let y of [-153,153]){part('Boom '+x+' '+y);box(24,230,19,grey,x/2,y/2).rotation.z=-Math.sign(x*y)*Math.PI/4;for(let [r,z,h,c] of [[28,3,44,dark],[25,27,9,blue],[9,44,16,grey]])mesh(new T.CylinderGeometry(r,r,h,48).rotateX(Math.PI/2),c,z,x,y);part('Propeller '+x+' '+y);for(let i=0;i<3;i++){let a=tau*i/3+x*.007+y*.004;mesh(new T.SphereGeometry(1,24,10),black,40,x+54*Math.cos(a),y+54*Math.sin(a)).scale.set(67,14,3);g.children.at(-1).rotation.z=a}}
}else if(kind==='rf'){
part('Radio board');box(84,84,5,0x157868);box(67,67,4,white,0,0,4);part('Patch');box(55,55,2,gold,0,0,7);for(let x of [-36,36])for(let y of [-36,36])mesh(new T.CylinderGeometry(4,4,3,24).rotateX(Math.PI/2),gold,3,x,y);
}else if(kind==='fan'){
part('Housing');for(let [r,h,c] of [[52,4,dark],[49,3,grey]])mesh(new T.TorusGeometry(r,h,12,90),c,0);part('Rotor');disc(18,0,16,blue);disc(10,9,3,white);for(let i=0;i<9;i++){let a=i*tau/9;let m=mesh(new T.SphereGeometry(1,32,12),blue,0,29*Math.cos(a),29*Math.sin(a));m.scale.set(17,10,2);m.rotation.order='ZYX';m.rotation.z=a+.45;m.rotation.x=.55}
}else if(kind==='sat'){
part('Bus');box(56,60,72,gold);box(59,63,5,grey,0,0,36);box(59,63,5,grey,0,0,-36);disc(19,47,19,white);disc(15,59,6,dark);disc(12,63,3,blue);box(242,9,10,grey);for(let s of [-1,1]){part('Array '+s);box(99,68,4,white,s*86);for(let i=0;i<6;i++)for(let j=0;j<4;j++)box(15,15,6,0x17388c,s*(46+i*16),j*16-24)}
}else{
part('Grip pad');disc(41,-16,3,black,43);
part('Chassis');disc(43,-13,3,grey,46);disc(46,-9,5,dark);disc(46,-6,1,black);
part('Control board');disc(42,-4.5,2,0x087364);marks(24,38,-3.3,2,4,.55,gold);marks(12,29,-2.6,6,5,2,black);marks(12,21,-2.8,2,4,1.5,white);
part('Encoder');disc(14,1,9,grey);disc(7,8,10,gold);
part('Index plate');disc(46,1,6,grey);disc(46,5,2,white,44);disc(33,6,1.2,black);marks(51,39,6.18,.75,3,.4,black,tau*.85,-tau*.417);marks(11,38,6.2,1.45,6,.46,black,tau*11/12,-tau*5/12);
part('Hub');disc(30,8,4,black);disc(29,10,2,grey);
part('Rotary dial');disc(30,11,2,orange,31);disc(31,18,12,orange);marks(72,31,18,1.35,1.4,11.8,orange);disc(31,25,2,orange,29);disc(26,26,.3,0xee4416);marks(1,21,26.35,2,10,.55,white,tau,-.24);
}
state.activeModel={label:kind,gltfPath:'Dial.glb',id:'dial'};state.models=[state.activeModel];state.spine={};
viewport.setSceneObject(root);state.parts=viewport.getParts();updateHudDims();viewbar.onModelLoaded();renderModeBar();hideLoading();
window.vp=viewport;window.bar=viewbar;
viewport.setStyle({grid:false,edges:false});
window.mode=async name=>{buildToken='demo';mod.context.params={tryEnvironment:'industrial',tryProfile:'rover'};mod.rpc=async(method,data)=>method==='viewer.buildGuide'?(await import('./guide/index.js')).compileGuide(data.parts):{};activeMode=name;renderModeBar();renderModeView()};
window.rf=()=>{const theta_deg=Array.from({length:61},(_,i)=>i*3),phi_deg=Array.from({length:121},(_,i)=>i*3);activeElectronics={farfield:{theta_deg,phi_deg,gain_dbi:theta_deg.map(t=>phi_deg.map(p=>6-22*(1-Math.cos(t*Math.PI/180))*(1+.3*Math.cos(p*Math.PI/90)))),solver:'Illustrative demo data',frequency_ghz:2.4,directivity_dbi:6,s11_min_db:-15,vswr_min:1.43}};enterRf3dMode({})};
