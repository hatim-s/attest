/** The studio: one sweep of floor, one key light, soft boxes for the glaze to reflect, a horse, two fences and their rails. */
import * as THREE from 'three';
import { railGeometry, standardsGeometry } from './figures.js';
import { lacquer, loadHorse } from './horse.js';
import { studioReflections } from './studio.js';
import { createFloorShadow } from './shadow.js';

/** Set up one renderer for the entire scroll, including palette changes. */
async function createStage(canvas, { palette, fences, quality = 1 }) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });

  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 0.95;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  const ground = new THREE.Color(palette.ground);
  renderer.setClearColor(ground, 1);

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(ground);
  const camera = new THREE.PerspectiveCamera(25, 1, 1, 260);
  const toLight = new THREE.Vector3(5.2, 5.6, -2.8).normalize();
  let reflections = studioReflections(renderer, palette.ground);
  scene.environment = reflections.texture;

  const key = new THREE.DirectionalLight('#fff6ea', 2.6);
  key.castShadow = true;
  key.shadow.mapSize.setScalar(2048);
  key.shadow.radius = 5;
  key.shadow.normalBias = 0.06;
  key.shadow.bias = -0.0008;
  Object.assign(key.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9, near: 1, far: 60 });
  scene.add(key, key.target);

  const horse = await loadHorse(palette.horse);
  scene.add(horse.root);

  const vivid = new THREE.Color(palette.rail),
    plain = new THREE.Color('#ffffff');

  const porcelain = lacquer({ color: palette.post, roughness: 0.5 }),
    paint = lacquer({
      vertexColors: true,
      color: '#ffffff',
      roughness: 0.6,
      clearcoat: 0.5,
      clearcoatRoughness: 0.2,
    });

  const standards = standardsGeometry(),
    rail = railGeometry(vivid, plain);

  const coarse = { standards: standardsGeometry(16), rail: railGeometry(vivid, plain, 1, 12) }; // shadows do not need the detail

  const shadow = createFloorShadow({
    toLight,
    softness: 0.11,
    color: new THREE.Color(palette.shadow),
    keyOpacity: 0.5,
    ambientOpacity: 0.42,
    resolution: quality > 0.6 ? 2048 : 1024,
    samples: quality > 0.6 ? 56 : 40,
  });

  scene.add(shadow.floor);
  shadow.addCaster(horse.mesh, 0, 0, horse.coarse);

  /** A thing on the set that casts and catches shadows. layer orders the depth ranges in the floor shadow. */
  const prop = (geometry, material, simple, layer) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    shadow.addCaster(mesh, 1, layer, simple);

    return mesh;
  };

  for (const z of fences) prop(standards, porcelain, coarse.standards, 1).position.z = z;
  const poles = fences.map(() => prop(rail, paint, coarse.rail, 2));

  let width = 1,
    height = 1;

  function resize(w, h, dpr) {
    if (w === width && h === height && dpr === renderer.getPixelRatio()) return;
    width = w;
    height = h;
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
  }

  /** shot is described in shots.js. pose goes to the horse. rails are the places of the poles, one each. */
  function draw({ shot, pose, rails }) {
    horse.pose(pose);
    rails.forEach((r, i) => {
      poles[i].position.set(r.x, r.y, r.z);
      poles[i].quaternion.copy(r.q);
    });

    const az = THREE.MathUtils.degToRad(shot.az),
      el = THREE.MathUtils.degToRad(shot.el);

    camera.position.set(
      shot.dist * Math.sin(az) * Math.cos(el),
      shot.up + shot.dist * Math.sin(el),
      shot.z + shot.dist * Math.cos(az) * Math.cos(el),
    );
    camera.lookAt(0, shot.up, shot.z);
    // shift moves the picture in the frame without changing the perspective
    camera.setViewOffset(width, height, -shot.right * width, -shot.down * height, width, height);
    camera.updateMatrixWorld();
    // One fence at a time: in a close view the other one is lost in the haze, however wide the window is.
    const depth = shot.floor + shot.behind;
    scene.fog.near = shot.dist + 0.6 * depth;
    scene.fog.far = shot.dist + 0.85 * depth;
    shadow.floor.material.uniforms.fogRange.value.set(
      shot.dist + shot.floor + 7,
      shot.dist + shot.floor + 33,
    );
    key.target.position.set(pose.x ?? 0, 1, pose.z);
    key.position.copy(key.target.position).addScaledVector(toLight, 28);
    scene.updateMatrixWorld();
    shadow.update(renderer, 0, shot.z - shot.behind, shot.side, shot.floor);
    renderer.render(scene, camera);
  }

  const point = new THREE.Vector3();

  /** Page position of a point on the set, for HTML labels. */
  const project = (x, y, z) => {
    point.set(x, y, z).project(camera);

    return [((point.x + 1) / 2) * width, ((1 - point.y) / 2) * height];
  };

  /** Change the glaze and reflected light without replaying the jump or reloading the model. */
  function recolor(next) {
    ground.set(next.ground);
    scene.fog.color.copy(ground);
    renderer.setClearColor(ground);
    horse.mesh.material.color.set(next.horse);
    porcelain.color.set(next.post);
    shadow.floor.material.uniforms.tint.value.set(next.shadow);
    reflections.dispose();
    reflections = studioReflections(renderer, next.ground);
    scene.environment = reflections.texture;
    const previous = poles[0].geometry;
    const striped = railGeometry(vivid.set(next.rail), plain);

    for (const pole of poles) pole.geometry = striped;
    previous.dispose();
  }

  return { draw, resize, project, recolor };
}

export { createStage };
