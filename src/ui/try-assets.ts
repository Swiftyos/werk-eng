import * as T from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';

// Metres in scene-local space. Fit after yaw so the footprint stays aligned
// with the collision proxy even when the room is resized non-uniformly.
export function fixtures(root:T.Group) {
  const batches=new Map<string,T.Matrix4[]>();
  function add(name:string,x:number,y:number,z:number,w:number,h:number,d:number,yaw=0) {
    const poses=batches.get(name)??[];
    const transform=new T.Matrix4().makeScale(w,h,d).setPosition(x,y,z);
    poses.push(transform.multiply(new T.Matrix4().makeRotationY(yaw)));
    batches.set(name,poses);
  }
  function load() {
    const loader=new GLTFLoader();
    for(const [name,poses] of batches) {
      loader.load(new URL(`../../vendor/try-maps/${name}.glb`,import.meta.url).href,({scene})=>{
        if(!root.parent?.parent) return; // another scene was selected during loading
        scene.updateMatrixWorld(true);
        const grass=name==='grass_medium_01';
        const bounds=new T.Box3().setFromObject(scene,true);
        scene.traverse(node=>{
          if(!(node instanceof T.Mesh)) return;
          if(grass && node.name!=='grass_medium_01_mid_b_LOD0') return;
          if(grass) bounds.setFromObject(node,true);
          const centre=bounds.getCenter(new T.Vector3()); centre.y=bounds.min.y;
          const size=bounds.getSize(new T.Vector3());
          const normalized=new T.Matrix4().makeScale(1/size.x,1/size.y,1/size.z)
            .multiply(new T.Matrix4().makeTranslation(-centre.x,-centre.y,-centre.z)).multiply(node.matrixWorld);
          const mesh=new T.InstancedMesh(node.geometry,node.material,poses.length);
          mesh.name=name;mesh.castShadow=mesh.receiveShadow=true;
          poses.forEach((pose,i)=>mesh.setMatrixAt(i,new T.Matrix4().multiplyMatrices(pose,normalized)));
          root.add(mesh);
        });
      },undefined,error=>console.error('Could not load scene fixture',name,error));
    }
  }
  return {add,load};
}
