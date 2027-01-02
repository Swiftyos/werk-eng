initViewBar({});
const kind=location.hash.slice(1),T=THREE;
const json=async k=>(await fetch('./'+k+'.json')).json();
if(['kestrel_vtol','power_rack','sat_rx_enclosure'].includes(kind)){
  const finishes=kind==='power_rack'?await json('power_rack.finishes'):undefined;
  const file=document.createElement('input');file.type='file';file.hidden=true;file.id='offline-demo';document.body.appendChild(file);
  await new Promise(r=>file.onchange=r); const blob=URL.createObjectURL(file.files[0]);
  await viewport.loadGltf(blob,[],undefined,finishes);URL.revokeObjectURL(blob);file.remove();
  const source=await json(({kestrel_vtol:'wind',power_rack:'loads',sat_rx_enclosure:'receiver'})[kind]);
  projectStudies=source.studies||[];activeElectronics=source.electronics||null;
  if(source.simulations){
    state.rootPath='/demo/rack';simRuns=source.simulations;
    mod.rpc=async(m,args)=>m==='viewer.listSimulations'?{simulations:simRuns}:m==='viewer.loadSimulationField'?source.fields[args.runId]:{};
  }
  window.readyFEA=()=>!!activeSimField;window.rfInfo=()=>({pos:rfGroup.position.toArray(),size:new T.Box3().setFromObject(rfGroup).getSize(new T.Vector3()).toArray()});
}else if(kind==='rover'){
const {GLTFLoader}=await import('three/examples/jsm/loaders/GLTFLoader.js');
const {scene:source}=await new GLTFLoader().loadAsync('./'+kind+'.glb');
const root=new T.Group(),groups={};
source.traverse(m=>{if(!m.isMesh)return;const id=m.name.split('__')[0];if(!groups[id]){let g=groups[id]=new T.Group();g.userData.partId=id;g.name=id;root.add(g)}groups[id].add(m.clone())});
let box=new T.Box3().setFromObject(root), c=box.getCenter(new T.Vector3()), size=box.getSize(new T.Vector3()), span=Math.max(...size.toArray());
root.children.forEach(g=>{g.children.forEach(m=>m.geometry.translate(-c.x,-c.y,-c.z).scale(.001,.001,.001))});

// Index the tire tread at its largest diameter so the spin starts on the ground, not in a groove.
if(location.search==='?roll')for(const g of root.children.filter(g=>g.name.includes('wheel'))){
  for(const m of g.children){let geom=m.geometry;geom.computeBoundingBox();let ctr=geom.boundingBox.getCenter(new T.Vector3()),p=geom.attributes.position;
    let angle=0,max=0;
    for(let i=0;i<p.count;i++){
      let x=p.getX(i)-ctr.x,z=p.getZ(i)-ctr.z,r=Math.hypot(x,z);
      if(r>max){angle=Math.atan2(x,-z);max=r}
    }
    geom.translate(-ctr.x,-ctr.y,-ctr.z).rotateY(angle).translate(ctr.x,ctr.y,ctr.z);
  }
}
viewport.setSceneObject(root);
for (const [id,part] of viewport.parts) for(const [mesh,mat] of part.originalMaterials){
 if(kind==='rover'){
  mat.color.set(id.includes('wheel')?0x1e2124:id.includes('base')?0xf9ae16:0x777e88);mat.metalness=id.includes('wheel')?.01:.48;mat.roughness=id.includes('wheel')?.77:.36;
  if(id.includes('wheel')){let g=mesh.geometry;g.computeBoundingBox();let c=g.boundingBox.getCenter(new T.Vector3()),p=g.attributes.position,colors=[];for(let i=0;i<p.count;i++){let r=Math.hypot(p.getX(i)-c.x,p.getZ(i)-c.z);let a=r<.081?.49:.018;colors.push(a,a*1.03,a*1.09)}g.setAttribute('color',new T.Float32BufferAttribute(colors,3));mat.color.set(0xffffff);mat.vertexColors=true}
 }
 if(kind==='iiwa'){mat.color.set(id.endsWith('0')||id.endsWith('7')?0x656b72:0xf3620c);mat.metalness=.29;mat.roughness=.39}
 mat.needsUpdate=true;
}

}else if(kind==='board'){
 const root=new T.Group(); const tag=(mesh,id)=>{mesh.name=id;mesh.userData.partId=id;root.add(mesh)};
 let data=await json(kind);data.forEach((m,i)=>{let g=new T.BufferGeometry();g.setAttribute('position',new T.Float32BufferAttribute(m.attributes.position.array,3));g.setIndex(m.index.array);g=g.toNonIndexed();let colors=new Float32Array(g.attributes.position.count*3);for(let f of m.brep_faces){let c=f.color||m.color||[.4,.4,.4];for(let j=f.first*3;j<3*f.last+3;j++)colors.set(c,j*3)}if(kind==='board'){
 let pos=g.attributes.position;
 for(let v=0;v<pos.count;v+=3){let h=[0,1,2].map(j=>pos.getZ(v+j)),x=pos.getX(v),y=pos.getY(v);let rgb=i?(Math.min(...h)>=-.01&&Math.max(...h)<2.55?0x252833:0xdcae51):Math.max(...h)<3.541?(Math.abs(x)>8.4&&Math.abs(x)<9.6?0xd8af56:0x087457):y>17||y< -8?0xb4b8bc:0x252732;let col=new T.Color(rgb);for(let j=v;j<v+3;j++)col.toArray(colors,j*3)}
 }g.setAttribute('color',new T.BufferAttribute(colors,3));g.computeVertexNormals();if(kind==='board')g.rotateZ(Math.PI/2);let mesh=new T.Mesh(g,new T.MeshStandardMaterial({vertexColors:true,metalness:.22,roughness:.4,side:T.DoubleSide}));if(kind==='sink'){mesh.material.vertexColors=false;mesh.material.color.set(0x7597b2);mesh.material.metalness=.68;mesh.material.roughness=.25}tag(mesh,'Component_'+i)})
let b=new T.Box3().setFromObject(root),c=b.getCenter(new T.Vector3()),size=b.getSize(new T.Vector3()),span=Math.max(...size.toArray());let scale=kind==='juno'?1/span:.001;
for(let g of root.children)g.geometry.translate(-c.x,-c.y,-c.z).scale(scale,scale,scale);span*=scale;

 viewport.setSceneObject(root);
}
state.activeModel={label:kind,id:kind,gltfPath:kind+'.glb'};state.models=[state.activeModel];state.spine={};
state.parts=viewport.getParts();updateHudDims();viewbar.onModelLoaded();renderModeBar();hideLoading();
viewport.setStyle({grid:kind!=='kestrel_vtol',edges:false});review.load(state.activeModel.gltfPath,undefined,1);review.visible(true);
let bb=new T.Box3().setFromObject(viewport.modelRoot),cc=bb.getCenter(new T.Vector3()),extent=bb.getSize(new T.Vector3()),span=Math.max(...extent.toArray());
window.dims={span,cc,extent,num:state.parts.length,mm:viewport.worldToMm};
window.orbit=(a,e,d,x=0,y=0,z=0)=>{let t=cc.clone().addScaledVector(new T.Vector3(x,y,z),span),u=new T.Vector3(Math.sin(a)*Math.cos(e),-Math.cos(a)*Math.cos(e),Math.sin(e));viewport.setCameraPose({eye:u.multiplyScalar(d*span).add(t).toArray(),target:t.toArray()});viewport.camera.near=span*.01;viewport.camera.updateProjectionMatrix()};
window.mode=async(name,probe=false)=>{
 buildToken='demo';mod.context.params=kind==='rover'?{tryEnvironment:'industrial',tryProfile:'device'}:{tryEnvironment:'field',tryProfile:'uav'};
 mod.rpc=async(method,data)=>{
  if(method!=='viewer.buildGuide')return {};
  const {compileGuide}=await import('./guide/index.js');window.partsInput=data.parts;
  const def=probe?undefined:await json(kind+'.glb.build');
  const plan=compileGuide(data.parts,def);if(!probe&&plan.generated) throw Error('unexpected fallback');
  plan.workshop=await json('workshop');window.plan=plan;return plan;
 };
 activeMode=name;renderModeBar();renderModeView();
};
window.aim=(x,y,z,a,e,d)=>{let v=viewport.cam||viewport.camera,t=new T.Vector3(x,y,z);viewport.controls.target.copy(t);v.position.set(Math.sin(a)*Math.cos(e),Math.sin(e),Math.cos(a)*Math.cos(e)).multiplyScalar(d).add(t);v.near=Math.min(.002,d*.02);v.far=50;v.updateProjectionMatrix();viewport.controls.update();viewport.dirty=true};
window.vp=viewport;window.bar=viewbar;
