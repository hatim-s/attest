/** The horse: its shape, its glaze and its poses. Everything is in model units (the horse is 4.8 tall, faces +Z). */
import { contacts } from './contact.js';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import horseGlb from './horse-porcelain.glb';

/** Soften the grazing reflections at the silhouette of the glaze. */
function lacquer(options, face = false) {
  const material = new THREE.MeshPhysicalMaterial({
    clearcoat: 1,
    clearcoatRoughness: 0.12,
    roughness: 0.42,
    ...options,
  });

  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <clearcoat_normal_fragment_begin>',
      /* glsl */ `
      {
        vec3 toEye = normalize( vViewPosition );
        normal = normalize( normal + toEye * max( 0.0, 0.22 - dot( normal, toEye ) ) );
        nonPerturbedNormal = normal;
      }
      #include <clearcoat_normal_fragment_begin>`,
    );

    if (!face) return;
    // A fine line in the glaze follows the lip around the muzzle. Coordinates
    // are along the face and across its profile in the generator's units.
    shader.vertexShader =
      'varying vec3 bindPoint;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
      #include <begin_vertex>
      bindPoint = vec3(position.x,-position.y,position.z) * 1250.0;`,
      );
    shader.fragmentShader =
      'varying vec3 bindPoint;\n' +
      shader.fragmentShader
        .replace(
          '#include <color_fragment>',
          `
        #include <color_fragment>
        vec2 p = bindPoint.yz - vec2(710.,595.);
        float u = dot(p,vec2(.6,-.8)), d = dot(p,vec2(.8,.6));
        float lip = abs(d + 23. - .09 * (u - 260.) - .0015 * (u-260.)*(u-260.));
        float mouth = smoothstep(228.,248.,u)*(1.-smoothstep(1.,3.+fwidth(lip),lip));
        vec2 cup = vec2(u-269.,d-49.+(u-269.)*.25)/vec2(23.,14.);
        float nostril = 1.-smoothstep(.53,1.15,length(cup));
        float line = max(mouth,nostril)*smoothstep(820.,870.,bindPoint.y);
        // An inset almond follows the same surface as the cheek. The two
        // arcs meet at the corners, with a fuller lid above the eye.
        vec2 eye = bindPoint.yz - vec2(770.,604.);
        float ex = (eye.x - .21*eye.y)/34.;
        float ey = eye.y + .21*eye.x;
        float arc = 1.-ex*ex;
        float upper = 15.*arc-ey, lower = 12.*arc+ey;
        float edge = min(upper, lower);
        float aa = max(.65,.6*fwidth(edge));
        float iris = smoothstep(-aa,aa,edge)*smoothstep(43.,66.,abs(bindPoint.x));
        float glint = 1.-smoothstep(.8,3.45,length(vec2(ex*34.-7.,ey-4.)));
        diffuseColor.rgb *= (1.-.94*line)*(1.-.95*iris);`,
        )
        .replace(
          '#include <normal_fragment_maps>',
          `
          #include <normal_fragment_maps>
          // Perturb the glaze with the slopes of the lid and the lower rim.
          float lid = (upper+6.)*.000145*exp(-.012*(upper+6.)*(upper+6.));
          float rim = (lower+3.)*.000089*exp(-.034*(lower+3.)*(lower+3.));
          vec2 slope = vec2(.7*ex*(lid+rim),lid-rim)
                     * (1.-smoothstep(.7,1.1,abs(ex))) * smoothstep(43.,66.,abs(bindPoint.x));
          slope += iris*vec2(-.00016*ex,-.000027*ey);
          vec3 dx = dFdx(-vViewPosition), dy = dFdy(-vViewPosition);
          vec3 a = cross(dy,normal), b = cross(normal,dx);
          float det = dot(dx,a);
          normal = normalize(abs(det)*normal-sign(det)*(dot(slope,dFdx(eye))*a+dot(slope,dFdy(eye))*b));
        `,
        )
        .replace(
          '#include <lights_physical_fragment>',
          `
        #include <lights_physical_fragment>
        // The cheek turns through two light cards at the throat.
        vec2 cheek = (bindPoint.yz - vec2(547.,521.))/vec2(215.,185.);
        float soften = .72*(1.-smoothstep(.36,1.,length(cheek)));
        vec2 jaw = (bindPoint.yz-vec2(674.,543.))/vec2(88.,91.);
        soften = max(soften,.87*(1.-smoothstep(.24,1.,length(jaw))));
        vec2 elbow = (bindPoint.yz-vec2(152.,48.))/vec2(130.,121.);
        soften += .84*(1.-smoothstep(.3,1.,length(elbow)));
        material.clearcoatRoughness += .34*soften;
        material.roughness += .2*soften;
        material.clearcoat *= (1.-.94*line)*(1.-soften)*(1.-.99*iris);
        totalEmissiveRadiance += vec3(.37,.42,.39)*glint*iris;
        material.specularColorBlended *= (1.-.9*line)*(1.-soften)*(1.-.95*iris);`,
        );
  };

  material.customProgramCacheKey = () => String(face);

  return material;
}

/** Average nearby surface directions at the roots of the limbs. This keeps
 * reflections continuous where the moving muscles meet the rib cage. */
function soften(geometry) {
  const { position, normal } = geometry.attributes;

  const cells = new Map(),
    p = new THREE.Vector3(),
    n = new THREE.Vector3();

  const samples = [];

  for (let i = 0; i < position.count; i++) {
    p.fromBufferAttribute(position, i).multiplyScalar(1250);

    if (
      geometry.attributes.color.getX(i) < 0.99 ||
      p.z < -235 ||
      p.z > 740 ||
      p.y > 845 ||
      p.y < -805
    )
      continue;
    const key = Math.floor(p.x / 112) + 100 * Math.floor(p.y / 112) + 10000 * Math.floor(p.z / 112);

    const sample = {
      i,
      key,
      point: p.clone(),
      direction: new THREE.Vector3().fromBufferAttribute(normal, i),
    };

    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(sample);
    samples.push(sample);
  }

  for (const { i, key, point, direction } of samples) {
    n.set(0, 0, 0);

    for (const x of [-1, 0, 1])
      for (const y of [-100, 0, 100])
        for (const z of [-10000, 0, 10000]) {
          for (const other of cells.get(key + x + y + z) ?? []) {
            const w = Math.max(0, 1 - point.distanceToSquared(other.point) / 12544);

            // The hidden tops of the muscles face inward. Only the
            // outer sweep should contribute to the long back reflection.
            const influence =
              other.i < geometry.userData.trunkCount
                ? 1
                : 1 -
                  THREE.MathUtils.smoothstep(point.z, 15, 170) *
                    (1 - THREE.MathUtils.smoothstep(point.z, 320, 425));

            n.addScaledVector(other.direction, w * w * w * influence);
          }
        }

    const blend =
      THREE.MathUtils.smoothstep(point.z, -235, -65) *
      (1 - THREE.MathUtils.smoothstep(point.z, 625, 713)) *
      THREE.MathUtils.smoothstep(point.y, -742, -650);

    if (n.lengthSq() < 0.001) continue;
    // Use one gently curved tangent field across the overlapping throat
    // and jaw. The neck section turns into the cheek under the ear.
    const { smoothstep } = THREE.MathUtils;
    const forward = -point.y;

    const cheek =
      smoothstep(360, 540, forward) *
      (1 - smoothstep(685, 774, forward)) *
      smoothstep(245, 400, point.z) *
      (1 - smoothstep(598, 710, point.z)) *
      smoothstep(28, 75, Math.abs(point.x));

    const across = (point.z - forward + 70) / 260;

    const jaw = new THREE.Vector3(
      Math.sign(point.x),
      across * 0.67 - (forward - 640) / 560,
      across * 0.75 + (point.z - 509) / 375,
    ).normalize();

    direction
      .clone()
      .lerp(n.normalize(), blend)
      .lerp(jaw, cheek)
      .normalize()
      .toArray(normal.array, 3 * i);
  }
}

/** All three primitives share the bind vertices. Only their triangle lists
 * differ. Keep the shoes for contact sampling and the sparse grid for shadows. */
async function loadHorse(glaze) {
  const bytes = horseGlb.buffer.slice(
    horseGlb.byteOffset,
    horseGlb.byteOffset + horseGlb.byteLength,
  );

  const gltf = await new GLTFLoader().parseAsync(bytes, '');
  const parts = {};
  gltf.scene.traverse((o) => {
    if (o.isSkinnedMesh) parts[o.material.name] = o;
  });
  const { Glaze: mesh, Hooves: shoes, Shadow: proxy } = parts;
  const coarse = proxy.geometry;
  proxy.removeFromParent();
  shoes.visible = false;
  const geometry = mesh.geometry;
  geometry.setIndex([...geometry.index.array, ...shoes.geometry.index.array]);
  geometry.computeVertexNormals();

  if (!geometry.userData.trunkCount) throw new Error('Missing torso range');
  soften(geometry);
  mesh.material = lacquer(
    { color: glaze, vertexColors: true, clearcoatRoughness: 0.19, roughness: 0.36 },
    true,
  );
  mesh.frustumCulled = false;
  mesh.castShadow = mesh.receiveShadow = true;
  const plant = contacts(gltf.scene, shoes);

  const soleVertices = [...new Set(shoes.geometry.index.array)];
  const sole = new THREE.Vector3();
  const root = new THREE.Group();
  root.add(gltf.scene);
  const mixer = new THREE.AnimationMixer(gltf.scene);

  const actions = Object.fromEntries(
    gltf.animations.map((clip) => {
      const action = mixer.clipAction(clip).play();
      action.setEffectiveWeight(0);

      return [clip.name, action];
    }),
  );

  const joint = (name) => gltf.scene.getObjectByName(name),
    tail = joint('Tail2'),
    neck = ['Neck2', 'Neck3', 'Head'].map(joint),
    ear = joint('Ear1L');

  // The mixer only writes joints whose clip value changed, so the twist is taken off again before each pose.
  const twisted = [...neck, ear, tail],
    untwisted = twisted.map((bone) => bone.quaternion.clone());

  const turned = new THREE.Quaternion(),
    swing = new THREE.Quaternion(),
    UP = new THREE.Vector3(0, 1, 0),
    SIDE = new THREE.Vector3(1, 0, 0);

  /** Swing a joint about an axis of the set, whatever way its own axes point. */
  function twist(bone, axis, angle) {
    bone.parent.getWorldQuaternion(turned);
    bone.quaternion.premultiply(
      swing.setFromAxisAngle(axis, angle).premultiply(turned.clone().invert()).multiply(turned),
    );
  }

  /** mix is a list of [clip, seconds, weight]. z is the distance along the track, y the height added to the clip's own. look turns the head, prick tips one ear forward. */
  function pose({ mix, z, x = 0, y = 0, yaw = 0, look = 0, prick = 0 }) {
    for (const action of Object.values(actions)) action.setEffectiveWeight(0);

    for (const [name, seconds, weight] of mix) {
      const action = actions[name],
        length = action.getClip().duration;

      action.time =
        name === 'Gallop' || name === 'Walk'
          ? ((seconds % length) + length) % length
          : THREE.MathUtils.clamp(seconds, 0, length - 1e-4);
      action.setEffectiveWeight(weight);
    }

    twisted.forEach((bone, i) => bone.quaternion.copy(untwisted[i]));
    const run = mix.find(([name]) => name === 'Gallop');
    root.updateMatrixWorld(true); // the hooves are measured against these matrices, so they must be those of the last pose

    const halt = mix.find(([name]) => name === 'Jump_toIdle'),
      rest = mix.find(([name]) => name === 'Idle')?.[2];

    plant(mixer, run && [run[2], run[1]], halt?.[1], rest, halt ? halt[2] + (rest ?? 0) : 1);
    twisted.forEach((bone, i) => untwisted[i].copy(bone.quaternion));
    root.position.set(x, y, z);
    root.rotation.y = yaw;

    // The low jump adds a negative offset after planting. Limit it while
    // the last hind foot still carries weight, using the posed hoof itself.
    if (y < 0) {
      root.updateMatrixWorld(true);
      let lowest = Infinity;

      for (const i of soleVertices) {
        shoes.getVertexPosition(i, sole).applyMatrix4(shoes.matrixWorld);
        lowest = Math.min(lowest, sole.y);
      }

      root.position.y += Math.max(0, 0.005 - lowest);
    }

    // A slight lift at the dock keeps the resting tail clear of the hocks.
    const idle = mix.find(([name]) => name === 'Idle')?.[2] ?? 0;

    if (idle) twist(tail, SIDE, 0.145 * idle);

    if (look) for (const bone of neck) twist(bone, UP, look / neck.length);

    if (prick) twist(ear, SIDE, prick);
  }

  return { root, mesh, coarse, pose };
}

export { lacquer, loadHorse };
