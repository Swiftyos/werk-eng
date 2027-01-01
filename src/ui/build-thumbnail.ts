import * as THREE from 'three';

// Render just the visible rows, sharing the viewer's WebGL context and geometry.
export function partThumbnail(renderer: THREE.WebGLRenderer, pivot: THREE.Group, size: THREE.Vector3, signal: AbortSignal) {
  const canvas = document.createElement('canvas');
  const width = 112;
  canvas.width = canvas.height = width;
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    const scene = new THREE.Scene();
    const model = pivot.clone();
    model.visible = true;
    model.position.set(0,0,0);
    model.quaternion.identity();
    const key = new THREE.DirectionalLight(0xffffff, 3);
    key.position.set(1,4,3);
    scene.add(model, key, new THREE.HemisphereLight(0xffffff,0xcccccc,1.7));
    const r = size.length() * .53 || 1;
    const camera = new THREE.OrthographicCamera(-r,r,r,-r,.001*r,10*r);
    camera.position.set(2,2,3).multiplyScalar(r);
    camera.lookAt(0,0,0);
    const target = new THREE.WebGLRenderTarget(width,width);
    target.texture.colorSpace = THREE.SRGBColorSpace;
    const previous = renderer.getRenderTarget();
    const pixels = new Uint8Array(width*width*4);
    try {
      renderer.setRenderTarget(target);
      renderer.render(scene,camera);
      renderer.readRenderTargetPixels(target,0,0,width,width,pixels);
    } finally {
      renderer.setRenderTarget(previous);
      target.dispose();
    }
    const ctx = canvas.getContext('2d')!;
    const image = ctx.createImageData(width,width);
    for (let y=0; y<width; y++) image.data.set(pixels.subarray(y*width*4,(y+1)*width*4),(width-y-1)*width*4);
    ctx.putImageData(image,0,0);
  });
  signal.addEventListener('abort', () => observer.disconnect(), {once: true});
  observer.observe(canvas);
  return canvas;
}
