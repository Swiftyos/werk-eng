initViewBar({});
const kind=location.hash.slice(1), T=THREE;
const {GLTFLoader}=await import('three/examples/jsm/loaders/GLTFLoader.js');
const {scene:source}=await new GLTFLoader().loadAsync('./'+kind+'.glb');
const root=new T.Group(),groups={};
source.traverse(m=>{if(!m.isMesh)return;const id=m.name.split('__')[0];if(!groups[id]){let g=groups[id]=new T.Group();g.userData.partId=id;g.name=id;root.add(g)}groups[id].add(m.clone())});
let box=new T.Box3().setFromObject(root), c=box.getCenter(new T.Vector3()), size=box.getSize(new T.Vector3()), span=Math.max(...size.toArray());
root.children.forEach(g=>{g.children.forEach(m=>m.geometry.translate(-c.x,-c.y,-c.z).scale(.001,.001,.001))});
state.activeModel={label:kind,gltfPath:kind+'.glb',id:kind};state.models=[state.activeModel];state.spine={};viewport.setSceneObject(root);state.parts=viewport.getParts();updateHudDims();viewbar.onModelLoaded();renderModeBar();hideLoading();
viewport.setStyle({grid:true,edges:false});
review.load(state.activeModel.gltfPath,undefined,1);review.visible(true);
span*=.001;
window.orbit=(a,e,d,x=0,y=0,z=0)=>{let r=d*span;viewport.setCameraPose({eye:[x+r*Math.sin(a)*Math.cos(e),y-r*Math.cos(a)*Math.cos(e),z+r*Math.sin(e)],target:[x,y,z]})};
window.mode=async name=>{buildToken='demo';mod.context.params={tryEnvironment:'industrial',tryProfile:'device'};mod.rpc=async(method,data)=>method==='viewer.buildGuide'?(await import('./guide/index.js')).compileGuide(data.parts):{};activeMode=name;renderModeBar();renderModeView()};
for (const [id,part] of viewport.parts) for(const [mesh,mat] of part.originalMaterials){
 if(kind==='rover'){
  mat.color.set(id.includes('wheel')?0x1e2124:id.includes('base')?0xf9ae16:0x777e88);mat.metalness=id.includes('wheel')?.01:.48;mat.roughness=id.includes('wheel')?.77:.36;
  if(id.includes('wheel')){let g=mesh.geometry;g.computeBoundingBox();let c=g.boundingBox.getCenter(new T.Vector3()),p=g.attributes.position,colors=[];for(let i=0;i<p.count;i++){let r=Math.hypot(p.getX(i)-c.x,p.getZ(i)-c.z);let a=r<.081?.49:.018;colors.push(a,a*1.03,a*1.09)}g.setAttribute('color',new T.Float32BufferAttribute(colors,3));mat.color.set(0xffffff);mat.vertexColors=true}
 }
 if(kind==='iiwa'){mat.color.set(id.endsWith('0')||id.endsWith('7')?0x656b72:0xf3620c);mat.metalness=.29;mat.roughness=.39}
 mat.needsUpdate=true;
}
window.bench=(i,t,angle,r,h)=>{tr.go(i,t);let aim=new T.Vector3(.073*Math.cos(angle),h,-.073*Math.sin(angle));viewport.controls.target.copy(aim);viewport.camera.position.set(r*Math.sin(angle),r*.62,r*Math.cos(angle)).add(aim);viewport.camera.near=.01;viewport.camera.far=100;viewport.camera.updateProjectionMatrix();viewport.controls.update();viewport.dirty=true};
window.vp=viewport;window.bar=viewbar;
