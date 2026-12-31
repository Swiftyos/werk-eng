import * as THREE from 'three';

type Vec3 = [number, number, number];
type FaceDef = [string, Vec3, Vec3, Vec3];
type AxisDef = [string, Vec3, string];

export interface ViewCubeViewport {
  turnTo(direction: Vec3): void;
  getCameraQuaternion(): [number, number, number, number];
}

export interface ViewCubeHandle {
  element: HTMLDivElement;
  destroy(): void;
}

const FACES: FaceDef[] = [
  ['Front', [1, 0, 0], [0, 1, 0], [0, 0, -1]],
  ['Back', [-1, 0, 0], [0, -1, 0], [0, 0, -1]],
  ['Left', [0, 1, 0], [-1, 0, 0], [0, 0, -1]],
  ['Right', [0, -1, 0], [1, 0, 0], [0, 0, -1]],
  ['Top', [0, 0, 1], [1, 0, 0], [0, -1, 0]],
  ['Bottom', [0, 0, -1], [1, 0, 0], [0, 1, 0]],
];

const AXES: AxisDef[] = [
  ['X', [1, 0, 0], '#c97b60'],
  ['Y', [0, 1, 0], '#7a9c62'],
  ['Z', [0, 0, 1], '#6a92c9'],
];

const H = 36;
const LONG = 96;
const MID = 75;
const SVG_NS = 'http://www.w3.org/2000/svg';

function dir(n: Vec3, u: Vec3, v: Vec3, i: number, j: number): Vec3 {
  return [
    n[0] + i * u[0] + j * v[0],
    n[1] + i * u[1] + j * v[1],
    n[2] + i * u[2] + j * v[2],
  ];
}

function named(d: Vec3): string {
  const l = [
    d[2] > 0 ? 'top' : d[2] < 0 ? 'bottom' : '',
    d[0] > 0 ? 'front' : d[0] < 0 ? 'back' : '',
    d[1] > 0 ? 'left' : d[1] < 0 ? 'right' : '',
  ].filter(Boolean);
  return l.join(' ') + (l.length === 1 ? '' : l.length === 2 ? ' edge' : ' corner');
}

function round(i: number, j: number): string {
  return [
    i !== -1 && j !== -1,
    i !== 1 && j !== -1,
    i !== 1 && j !== 1,
    i !== -1 && j !== 1,
  ]
    .map(r => (r ? '7px' : '0'))
    .join(' ');
}

function buildAxesSvg() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 150 150');
  svg.setAttribute('aria-hidden', 'true');
  for (const [name, , color] of AXES) {
    const g = document.createElementNS(SVG_NS, 'g');
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', '3');
    line.setAttribute('stroke-linecap', 'round');

    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('r', '9.5');
    dot.setAttribute('fill', color);

    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('fill', '#fff');
    text.setAttribute('font-size', '11');
    text.setAttribute('font-weight', '600');
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('dominant-baseline', 'central');
    text.textContent = name;

    g.append(line, dot, text);
    svg.appendChild(g);
  }
  return svg;
}

/**
 * Interactive 3D CAD ViewCube ported from Engineering Toolkit.
 * Tracks camera orientation every animation frame; clicking any face, edge, or
 * corner smoothly turns the viewport camera to that direction.
 */
export function createViewCube(viewport: ViewCubeViewport): ViewCubeHandle {
  const root = document.createElement('div');
  root.className = 'v-cube';

  const under = buildAxesSvg();
  const above = buildAxesSvg();
  const cubeWrap = document.createElement('div');

  const faceEls: HTMLDivElement[] = [];
  const patchMap = new Map<string, HTMLButtonElement[]>();
  let hoveredKey = '';

  const setHovered = (key: string) => {
    if (hoveredKey === key) return;
    if (hoveredKey && patchMap.has(hoveredKey)) {
      for (const b of patchMap.get(hoveredKey)!) b.classList.remove('on');
    }
    hoveredKey = key;
    if (hoveredKey && patchMap.has(hoveredKey)) {
      for (const b of patchMap.get(hoveredKey)!) b.classList.add('on');
    }
  };

  const look = (d: Vec3) => {
    viewport.turnTo(d[0] || d[1] ? d : [0, -0.001, d[2]]);
  };

  for (const [name, n, u, v] of FACES) {
    const faceEl = document.createElement('div');
    faceEl.className = 'v-face';

    for (const j of [-1, 0, 1]) {
      for (const i of [-1, 0, 1]) {
        const d = dir(n, u, v, i, j);
        const key = d.join(',');
        const says = `Look from the ${named(d)}`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.style.borderRadius = round(i, j);
        btn.tabIndex = i || j ? -1 : 0;
        btn.setAttribute('aria-label', says);
        btn.title = says;
        btn.addEventListener('pointerenter', () => setHovered(key));
        btn.addEventListener('pointerleave', () => setHovered(''));
        btn.addEventListener('click', () => look(d));

        if (!patchMap.has(key)) patchMap.set(key, []);
        patchMap.get(key)!.push(btn);
        faceEl.appendChild(btn);
      }
    }

    const label = document.createElement('span');
    label.textContent = name;
    faceEl.appendChild(label);
    cubeWrap.appendChild(faceEl);
    faceEls.push(faceEl);
  }

  root.append(under, cubeWrap, above);

  let rafId = 0;
  let lastQuatKey = '';
  const mat = new THREE.Matrix4();
  const quat = new THREE.Quaternion();
  const vec = new THREE.Vector3();

  const tick = () => {
    rafId = requestAnimationFrame(tick);
    if (!root.isConnected) return;
    const q = viewport.getCameraQuaternion();
    const key = `${q[0].toFixed(4)},${q[1].toFixed(4)},${q[2].toFixed(4)},${q[3].toFixed(4)}`;
    if (key === lastQuatKey) return;
    lastQuatKey = key;

    quat.set(q[0], q[1], q[2], q[3]);
    mat.makeRotationFromQuaternion(quat).invert();

    const project = (v: Vec3): Vec3 => {
      vec.set(v[0], v[1], v[2]).applyMatrix4(mat);
      return [vec.x, -vec.y, vec.z];
    };

    FACES.forEach(([, n, u, v], idx) => {
      const el = faceEls[idx];
      if (!el) return;
      const way = project(n);
      const pu = project(u);
      const pv = project(v);
      const lit = Math.max(0, way[0] * -0.35 + way[1] * -0.6 + way[2] * 0.72);
      const cols = [pu, pv, way]
        .map(c => `${c[0].toFixed(5)},${c[1].toFixed(5)},${c[2].toFixed(5)},0`)
        .join(',');
      el.style.transform = `matrix3d(${cols},0,0,0,1) translateZ(${H}px)`;
      el.style.backgroundColor = `hsl(70 7% ${(80 + 14 * lit).toFixed(1)}%)`;
    });

    const from = project([-1, -1, -1]);
    AXES.forEach(([, a], idx) => {
      const to = project(a);
      const x = MID + from[0] * H;
      const y = MID + from[1] * H;
      const x1 = x + to[0] * LONG;
      const y1 = y + to[1] * LONG;
      const seen = [0, 1, 2].some(k => k !== idx && project(AXES[k][1])[2] < -0.001);

      const layers: Array<[SVGSVGElement, boolean]> = [
        [under, !seen],
        [above, seen],
      ];
      for (const [svg, shows] of layers) {
        const g = svg.children[idx] as SVGGElement | undefined;
        if (!g) continue;
        g.style.display = shows ? '' : 'none';
        const line = g.children[0];
        const dot = g.children[1];
        const word = g.children[2];
        if (!line || !dot || !word) continue;
        line.setAttribute('x1', x.toFixed(1));
        line.setAttribute('y1', y.toFixed(1));
        line.setAttribute('x2', x1.toFixed(1));
        line.setAttribute('y2', y1.toFixed(1));
        dot.setAttribute('cx', x1.toFixed(1));
        dot.setAttribute('cy', y1.toFixed(1));
        word.setAttribute('x', x1.toFixed(1));
        word.setAttribute('y', y1.toFixed(1));
      }
    });
  };

  tick();

  return {
    element: root,
    destroy() {
      cancelAnimationFrame(rafId);
      root.remove();
    },
  };
}
