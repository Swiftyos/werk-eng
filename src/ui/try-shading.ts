import * as T from 'three';

// Opposing depth samples cancel on sloping planes. Limit the horizon search
// in metres so an unrelated object in front of a wall cannot darken it.
export function contactShading(renderer:T.WebGLRenderer) {
  const target=new T.WebGLRenderTarget(1,1,{
    type:T.HalfFloatType,depthTexture:new T.DepthTexture(1,1),samples:2,
  });
  const screen=new T.Scene(), camera=new T.OrthographicCamera(-1,1,1,-1,0,1);
  const material=new T.ShaderMaterial({
    depthTest:false,depthWrite:false,
    uniforms:{image:{value:target.texture},zMap:{value:target.depthTexture},
      clipRange:{value:new T.Vector2()},pixels:{value:new T.Vector2()},focal:{value:1}},
    vertexShader:`varying vec2 coord;
      void main(){ coord=uv; gl_Position=vec4(position.xy,0.,1.); }`,
    fragmentShader:`varying vec2 coord;
      uniform sampler2D image,zMap;
      uniform vec2 clipRange,pixels;
      uniform float focal;
      float distanceAt(vec2 p){
        float nearZ=clipRange.x, farZ=clipRange.y;
        return nearZ*farZ / (nearZ+(1.-texture2D(zMap,p).x)*(farZ-nearZ));
      }
      float horizon(vec2 p,float z,float r){
        float dz=z-distanceAt(p);
        return dz*inversesqrt(r*r+dz*dz)*(1.-smoothstep(.18,.72,abs(dz)));
      }
      void main(){
        vec3 rgb=texture2D(image,coord).rgb;
        float z=distanceAt(coord);
        if(z<45.){
          float occlusion=0.;
          vec2 axis=vec2(.96,.28);
          for(int i=0;i<8;i++){
            float f=(float(i)+.5)/8.;
            float radius=1.5+f*f*min(35.,.32*focal/z);
            vec2 stepUV=axis*radius/pixels;
            float r=radius*z/focal;
            float a=horizon(coord+stepUV,z,r), b=horizon(coord-stepUV,z,r);
            occlusion+=clamp(a+b-.075,0.,1.);
            axis=mat2(.36236,.93204,-.93204,.36236)*axis;
          }
          rgb*=1.-.105*occlusion*(1.-smoothstep(16.,45.,z));
        }
        gl_FragColor=vec4(rgb,1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const quad=new T.Mesh(new T.PlaneGeometry(2,2),material);
  screen.add(quad);
  const supported=renderer.extensions.has('EXT_color_buffer_float');
  return {
    render(scene:T.Scene,eye:T.PerspectiveCamera) {
      const u=material.uniforms;
      const size=renderer.getDrawingBufferSize(u.pixels.value);
      if (!supported || size.x*size.y>3200000) return renderer.render(scene,eye);
      target.setSize(size.x,size.y);
      u.clipRange.value.set(eye.near,eye.far);
      u.focal.value=eye.projectionMatrix.elements[5]*size.y*.5;
      renderer.setRenderTarget(target);
      renderer.render(scene,eye);
      renderer.setRenderTarget(null);
      renderer.render(screen,camera);
    },
    dispose(){target.dispose();material.dispose();quad.geometry.dispose();},
  };
}
