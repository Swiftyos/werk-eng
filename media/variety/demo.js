initViewBar({});
const kind=location.hash.slice(1),T=THREE,root=new T.Group(),json=async f=>(await fetch('./'+f+'.json')).json();
const tag=(obj,id)=>{obj.name=id;obj.userData.partId=id;root.add(obj)};
let result;
if(kind==='juno'){
 const {GLTFLoader}=await import('three/examples/jsm/loaders/GLTFLoader.js');const {scene}=await new GLTFLoader().loadAsync('./juno.glb');
 scene.rotation.x+=Math.PI/2;scene.updateMatrixWorld(true);scene.traverse(m=>{if(m.isMesh){let n=m.clone(false);n.geometry=m.geometry.clone().applyMatrix4(m.matrixWorld);n.position.setScalar(0);n.scale.setScalar(1);n.rotation.set(0,0,0);tag(n,m.name)}});
}else if(kind==='link'){
 result=await json('field');let g=new T.BufferGeometry();g.setAttribute('position',new T.Float32BufferAttribute(result.mesh.vertices_mm,3));g.setIndex(result.mesh.triangles);g.computeVertexNormals();tag(new T.Mesh(g,new T.MeshStandardMaterial({color:0xa3b1c0,roughness:.31,metalness:.69})),'Machined link');
}else{
 let data=await json(kind);data.forEach((m,i)=>{let g=new T.BufferGeometry();g.setAttribute('position',new T.Float32BufferAttribute(m.attributes.position.array,3));g.setIndex(m.index.array);g=g.toNonIndexed();let colors=new Float32Array(g.attributes.position.count*3);for(let f of m.brep_faces){let c=f.color||m.color||[.4,.4,.4];for(let j=f.first*3;j<3*f.last+3;j++)colors.set(c,j*3)}if(kind==='board'){
 let pos=g.attributes.position;
 for(let v=0;v<pos.count;v+=3){let h=[0,1,2].map(j=>pos.getZ(v+j)),x=pos.getX(v),y=pos.getY(v);let rgb=i?(Math.min(...h)>=-.01&&Math.max(...h)<2.55?0x252833:0xdcae51):Math.max(...h)<3.541?(Math.abs(x)>8.4&&Math.abs(x)<9.6?0xd8af56:0x087457):y>17||y< -8?0xb4b8bc:0x252732;let col=new T.Color(rgb);for(let j=v;j<v+3;j++)col.toArray(colors,j*3)}
 }g.setAttribute('color',new T.BufferAttribute(colors,3));g.computeVertexNormals();if(kind==='board')g.rotateZ(Math.PI/2);let mesh=new T.Mesh(g,new T.MeshStandardMaterial({vertexColors:true,metalness:.22,roughness:.4,side:T.DoubleSide}));if(kind==='sink'){mesh.material.vertexColors=false;mesh.material.color.set(0x7597b2);mesh.material.metalness=.68;mesh.material.roughness=.25}tag(mesh,'Component_'+i)})
}
let b=new T.Box3().setFromObject(root),c=b.getCenter(new T.Vector3()),size=b.getSize(new T.Vector3()),span=Math.max(...size.toArray());let scale=kind==='juno'?1/span:.001;
for(let g of root.children)g.geometry.translate(-c.x,-c.y,-c.z).scale(scale,scale,scale);span*=scale;
state.activeModel={label:kind,gltfPath:kind+'.glb',id:kind};state.models=[state.activeModel];state.spine={};viewport.setSceneObject(root);state.parts=viewport.getParts();updateHudDims();viewbar.onModelLoaded();renderModeBar();hideLoading();viewport.setStyle({grid:kind!=='juno',edges:false});review.load(state.activeModel.gltfPath,undefined,1);review.visible(true);
viewport.camera.near=span*.01;viewport.camera.updateProjectionMatrix();
window.orbit=(a,e,d,x=0,y=0,z=0)=>{let r=d*span;viewport.setCameraPose({eye:[x+r*Math.sin(a)*Math.cos(e),y-r*Math.cos(a)*Math.cos(e),z+r*Math.sin(e)],target:[x,y,z]})};
window.fea=()=>{let f=result;f.case_label='Plane stress · 2.25 kN';let s=f.summary;s.yield_strength_mpa=276;s.safety_factor=276/s.peak_stress_mpa;f.annotations.loads[0].mass_kg=2250/9.80665;simBendingMult=20;activeMode='simulation';document.querySelector('.sc-shell').classList.add('is-sim-mode');activeSimRunId=f.run_id;activeSimField=f;renderModeBar();review.visible(false);el.simOverlay.hidden=false;el.viewbar.hidden=true;showSimulationEmpty(false);applyCadGhosting(true);renderSimulationHud(f,f.run_id);buildSimulationScene(f)};
window.heat=async()=>{const curves=await json('curves');let data={title:'Heat pulse',solver:'ngspice · assumed RC network',summary:'Illustrative thermal model',limitations:'Not measured hardware',parameters:[{label:'Power (W)',min:1,max:10,value:5,step:1}],metrics:[{label:'Duration',value:300,unit:'s'}],plots:curves.map((points,i)=>({title:i?'Heat sink':'Junction',x:'Time (s)',y:'Temperature (°C)',points}))};el.modeView.hidden=false;el.viewbar.hidden=true;review.visible(false);openField(el.modeView,viewport,data,new Date(),escHtml,()=>{},()=>{});};
window.pattern=()=>{let theta_deg=Array.from({length:61},(_,i)=>i*3),phi_deg=Array.from({length:121},(_,i)=>i*3);activeElectronics={farfield:{theta_deg,phi_deg,gain_dbi:theta_deg.map(t=>phi_deg.map(p=>1.76+20*Math.log10(Math.max(.001,Math.sqrt(1-Math.sin(t*Math.PI/180)**2*Math.cos(p*Math.PI/180)**2))))),solver:'Example only · ideal dipole, not module data',frequency_ghz:2.4,directivity_dbi:1.76,s11_min_db:-14,vswr_min:1.5}};review.visible(false);enterRf3dMode({});document.querySelector('#rf-tog-anim')?.click()};
window.vp=viewport;window.bar=viewbar;
