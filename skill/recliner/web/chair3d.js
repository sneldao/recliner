// chair3d.js — the Recliner, rendered for real.
// A procedural plush recliner (no model files: rounded cushions, articulated backrest
// and footrest) in a dark furniture studio: one warm key lamp, a cool rim, shadows
// pooling on the floor. The chair reclines as your run progresses and its upholstery
// is yours to choose. Everything local: vendored three.js, zero network.
//
//   import { createChairScene, UPHOLSTERY } from '/chair3d.js';
//   const scene = createChairScene(canvas, { recline: 0.2 });
//   scene.setRecline(0.6); scene.setUpholstery('sage'); scene.dispose();

import * as THREE from './vendor/three.module.min.js';
import { RoundedBoxGeometry } from './vendor/RoundedBoxGeometry.js';

export const UPHOLSTERY = {
  cognac:  { label: 'Cognac leather', color: 0x8a4520, roughness: 0.58, sheen: 0.3, sheenColor: 0xb8763e, swatch: '#8a4520' },
  sage:    { label: 'Sage leather', color: 0x6e7355, roughness: 0.58, sheen: 0.3, sheenColor: 0x9aa07a, swatch: '#6e7355' },
  oxblood: { label: 'Oxblood leather', color: 0x5e2722, roughness: 0.5, sheen: 0.4, sheenColor: 0xa0503f, swatch: '#5e2722' },
  boucle:  { label: 'Cream bouclé', color: 0xdcc9a4, roughness: 0.92, sheen: 1.0, sheenColor: 0xfff3d8, swatch: '#dcc9a4' },
  noir:    { label: 'Noir leather', color: 0x28211c, roughness: 0.46, sheen: 0.35, sheenColor: 0x6e5c48, swatch: '#28211c' },
};
export const DEFAULT_UPHOLSTERY = 'cognac';

const STORE_KEY = 'recliner-upholstery';
export function savedUpholstery() {
  try { return UPHOLSTERY[localStorage.getItem(STORE_KEY)] ? localStorage.getItem(STORE_KEY) : DEFAULT_UPHOLSTERY; } catch { return DEFAULT_UPHOLSTERY; }
}
export function saveUpholstery(key) {
  try { localStorage.setItem(STORE_KEY, key); } catch { /* private mode */ }
}

function fabricMaterial(key) {
  const u = UPHOLSTERY[key] || UPHOLSTERY[DEFAULT_UPHOLSTERY];
  return new THREE.MeshPhysicalMaterial({
    color: u.color,
    roughness: u.roughness,
    metalness: 0,
    sheen: u.sheen,
    sheenRoughness: 0.65,
    sheenColor: new THREE.Color(u.sheenColor),
    clearcoat: 0,
  });
}

// The plush recliner. Faces +X. Cushions are rounded boxes, plump and slightly
// oversized — comfort reads through silhouette, not detail.
function buildChair(fabric) {
  const chair = new THREE.Group();
  const walnut = new THREE.MeshStandardMaterial({ color: 0x2e1c0e, roughness: 0.55, metalness: 0.05 });

  const cushion = (w, h, d, r = 0.045) => {
    const m = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 5, r), fabric);
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  };

  // Pedestal: low wide walnut base with a short column.
  const base = new THREE.Mesh(new RoundedBoxGeometry(0.52, 0.045, 0.5, 4, 0.02), walnut);
  base.position.set(0.02, 0.0225, 0);
  base.castShadow = true;
  base.receiveShadow = true;
  const column = new THREE.Mesh(new RoundedBoxGeometry(0.22, 0.26, 0.18, 4, 0.02), walnut);
  column.position.set(0, 0.17, 0);
  column.castShadow = true;
  chair.add(base, column);

  // Seat cushion.
  const seat = cushion(0.56, 0.17, 0.54);
  seat.position.set(0.02, 0.42, 0);
  chair.add(seat);

  // Armrests: plump rounded cushions on walnut supports, one each side.
  for (const side of [-1, 1]) {
    const support = new THREE.Mesh(new RoundedBoxGeometry(0.42, 0.16, 0.075, 4, 0.02), walnut);
    support.position.set(0.03, 0.47, side * 0.285);
    support.castShadow = true;
    const arm = cushion(0.46, 0.11, 0.13, 0.05);
    arm.position.set(0.03, 0.585, side * 0.285);
    chair.add(support, arm);
  }

  // Backrest: pivot group at the rear top of the seat. Two cushions — the lower back
  // pad and the headrest pad — plus a small gap that reads as plush segmentation.
  const backrest = new THREE.Group();
  backrest.position.set(-0.21, 0.44, 0); // pivot low, at the rear of the seat
  const lowerBack = cushion(0.16, 0.46, 0.46, 0.065);
  lowerBack.position.set(-0.02, 0.18, 0);
  const headrest = cushion(0.17, 0.3, 0.44, 0.07);
  headrest.position.set(-0.045, 0.53, 0);
  headrest.rotation.z = 0.04;
  backrest.add(lowerBack, headrest);
  backrest.rotation.z = -0.16; // even upright, a recliner leans a little
  chair.add(backrest);

  // Footrest: pivot group at the front bottom edge of the seat. Stowed it folds down
  // under the seat front; extended it swings up to carry your legs.
  const footrest = new THREE.Group();
  footrest.position.set(0.28, 0.38, 0); // pivot at seat front
  const footPad = cushion(0.3, 0.09, 0.44, 0.04);
  footPad.position.set(0.16, 0, 0);
  footrest.add(footPad);
  // stowed: folded down and tucked under the seat front
  footrest.rotation.z = -2.05;
  chair.add(footrest);

  // The recline lever on the right side — the little ritual detail.
  const leverArm = new THREE.Mesh(new RoundedBoxGeometry(0.025, 0.09, 0.02, 3, 0.008), walnut);
  leverArm.position.set(0.18, 0.36, 0.29);
  leverArm.rotation.x = 0.4;
  const leverKnob = new THREE.Mesh(new THREE.SphereGeometry(0.022, 16, 12), walnut);
  leverKnob.position.set(0.18, 0.315, 0.31);
  chair.add(leverArm, leverKnob);

  chair.userData.backrest = backrest;
  chair.userData.footrest = footrest;
  return chair;
}

// Recline mapping: upright is a slight lean; full recline is deep and lazy.
// Footrest leads, backrest follows — like the real mechanism.
function applyRecline(chair, t) {
  const backrest = chair.userData.backrest;
  const footrest = chair.userData.footrest;
  const foot = Math.min(1, t * 1.8); // footrest swings up early, like the real mechanism
  const back = Math.max(0, (t - 0.12) / 0.88); // backrest joins after
  footrest.rotation.z = -2.05 + foot * 2.0; // up to just past horizontal
  backrest.rotation.z = -0.16 - back * 0.58; // tips deep backward
}

function radialPoolTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(128, 128, 8, 128, 128, 128);
  g.addColorStop(0, 'rgba(255, 190, 110, 0.32)');
  g.addColorStop(0.45, 'rgba(255, 170, 90, 0.12)');
  g.addColorStop(1, 'rgba(255, 160, 80, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createChairScene(canvas, opts = {}) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  } catch {
    return null; // caller keeps the SVG fallback
  }
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 30);

  const fabric = fabricMaterial(opts.upholstery || savedUpholstery());
  const chair = buildChair(fabric);
  scene.add(chair);

  // The studio: a warm key lamp upper front-right, a cooler rim behind-left, faint fill.
  const key = new THREE.SpotLight(0xffb670, 30, 0, 0.62, 0.95, 1.6);
  key.position.set(1.7, 2.5, 1.4);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.bias = -0.0005;
  key.shadow.radius = 6;
  const rim = new THREE.DirectionalLight(0x9db4d8, 1.35);
  rim.position.set(-2.2, 1.6, -1.8);
  const fill = new THREE.DirectionalLight(0xffcf99, 0.4);
  fill.position.set(1.4, 0.8, -1.6);
  const ambient = new THREE.AmbientLight(0x60442a, 1.05);
  scene.add(key, rim, fill, ambient);
  key.target = chair;
  scene.add(key.target);

  // Floor: shadow-catcher only, plus a pooled-lamplight disc.
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), new THREE.ShadowMaterial({ opacity: 0.5 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);
  const pool = new THREE.Mesh(
    new THREE.CircleGeometry(1.15, 48),
    new THREE.MeshBasicMaterial({ map: radialPoolTexture(), transparent: true, depthWrite: false })
  );
  pool.rotation.x = -Math.PI / 2;
  pool.position.y = 0.002;
  scene.add(pool);

  // Framing: gentle 3/4 view, slightly above seat level.
  const baseAngle = opts.angle ?? -0.62; // orbit around Y
  const dist = opts.distance ?? 2.6;
  const height = opts.height ?? 1.05;
  function placeCamera(angle) {
    camera.position.set(Math.cos(angle) * dist, height, Math.sin(angle) * dist);
    camera.lookAt(0.0, 0.5, 0);
  }

  const state = {
    recline: opts.recline ?? 0.35,
    targetRecline: opts.recline ?? 0.35,
    angle: baseAngle,
    pointerX: 0,
    pointerY: 0,
    t0: performance.now(),
    visible: true,
    disposed: false,
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
  };
  applyRecline(chair, state.recline);

  function resize() {
    const w = canvas.clientWidth || 300;
    const h = canvas.clientHeight || 200;
    if (canvas.width !== Math.round(w * renderer.getPixelRatio()) || canvas.height !== Math.round(h * renderer.getPixelRatio())) {
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
  }

  const io = new IntersectionObserver((entries) => { state.visible = entries[0]?.isIntersecting !== false; }, { threshold: 0.02 });
  io.observe(canvas);

  const onPointer = (e) => {
    const r = canvas.getBoundingClientRect();
    state.pointerX = ((e.clientX - r.left) / Math.max(1, r.width) - 0.5) * 2;
    state.pointerY = ((e.clientY - r.top) / Math.max(1, r.height) - 0.5) * 2;
  };
  if (!state.reduced && opts.parallax !== false) {
    canvas.closest('main')?.addEventListener('pointermove', onPointer, { passive: true });
  }

  let raf = 0;
  function frame(now) {
    if (state.disposed) return;
    if (!canvas.isConnected) { api.dispose(); return; } // SPA navigation removed us: stop the loop for good
    raf = requestAnimationFrame(frame);
    if (!state.visible || document.hidden) return;
    resize();
    // ease the mechanism toward its target — a chair never snaps, it glides
    state.recline += (state.targetRecline - state.recline) * 0.055;
    applyRecline(chair, state.recline);
    // showroom sway + pointer parallax, both tiny: this is furniture, not a toy
    const t = (now - state.t0) / 1000;
    const sway = state.reduced ? 0 : Math.sin(t * 0.35) * 0.045;
    const drift = state.reduced ? 0 : state.pointerX * 0.06;
    placeCamera(baseAngle + sway + drift);
    camera.position.y = height + (state.reduced ? 0 : Math.sin(t * 0.5) * 0.012 - state.pointerY * 0.03);
    camera.lookAt(0.0, 0.5, 0);
    renderer.render(scene, camera);
  }
  raf = requestAnimationFrame(frame);

  const api = {
    get upholstery() { return fabric.userData.key; },
    setRecline(t, immediate = false) {
      state.targetRecline = Math.max(0, Math.min(1, t));
      if (immediate || state.reduced) { state.recline = state.targetRecline; }
    },
    setUpholstery(key) {
      const u = UPHOLSTERY[key];
      if (!u) return;
      fabric.color.setHex(u.color);
      fabric.roughness = u.roughness;
      fabric.sheen = u.sheen;
      fabric.sheenColor.setHex(u.sheenColor);
      fabric.needsUpdate = true;
      fabric.userData.key = key;
    },
    pose(angle) { state.angle = angle; },
    dispose() {
      state.disposed = true;
      cancelAnimationFrame(raf);
      io.disconnect();
      renderer.dispose();
      canvas.closest('main')?.removeEventListener('pointermove', onPointer);
    },
  };
  return api;
}

// Small upholstery swatch row. onPick(key, sceneApi) is wired by the caller.
export function swatchRow(current, onPick) {
  const row = document.createElement('div');
  row.className = 'swatches';
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Upholstery');
  for (const [key, u] of Object.entries(UPHOLSTERY)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `swatch${key === current ? ' on' : ''}`;
    b.style.setProperty('--sw', u.swatch);
    b.title = u.label;
    b.setAttribute('aria-label', u.label);
    b.onclick = () => {
      saveUpholstery(key);
      row.querySelectorAll('.swatch').forEach((el) => el.classList.remove('on'));
      b.classList.add('on');
      onPick(key);
    };
    row.appendChild(b);
  }
  return row;
}
