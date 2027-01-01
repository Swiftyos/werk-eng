import * as THREE from 'three';

// Keep type in screen pixels while the anchor follows the front edge of each tray.
export function trayLabels(host: HTMLElement, camera: THREE.Camera, anchors: Map<string, THREE.Vector3>) {
  const tags = Array.from(anchors, ([name, anchor]) => {
    const tag = document.createElement('span');
    tag.className = 'bp-tray-tag';
    tag.textContent = name;
    host.append(tag);
    return {tag, anchor, point: new THREE.Vector3()};
  });
  function update() {
    const width = host.clientWidth, height = host.clientHeight;
    camera.updateMatrixWorld();
    const occupied: {x: number; y: number; half: number}[] = [];
    for (const {tag, point, anchor} of tags) {
      point.copy(anchor).project(camera);
      if (Math.max(Math.abs(point.x), Math.abs(point.y), Math.abs(point.z)) > 1) {
        tag.hidden = true;
        continue;
      }
      tag.hidden = false;
      const half = tag.offsetWidth / 2;
      const x = Math.max(half + 4, Math.min(width - half - 4, (1 + point.x) * width / 2));
      const base = Math.min(height * .94 - 18, Math.max(18, (1 - point.y) * height / 2));
      const y = [base, base + 32, base - 32].find(y => y >= 16 && y <= height * .94 - 14 &&
        occupied.every(p => Math.abs(x - p.x) > half + p.half + 5 || Math.abs(y - p.y) >= 31));
      if (y === undefined) {
        tag.hidden = true;
        continue;
      }
      occupied.push({x, y, half});
      tag.style.left = `${Math.round(x)}px`;
      tag.style.top = `${Math.round(y)}px`;
    }
  }
  const observer = new ResizeObserver(update);
  observer.observe(host);
  update();
  return {update, dispose() {
    observer.disconnect();
    for (const {tag} of tags) tag.remove();
  }};
}
