import * as THREE from 'three';

const { smoothstep, lerp } = THREE.MathUtils;

/** Horizontal distance still to travel while the forefeet take the weight and the hind legs step under. */
function remaining(t) {
  const u = Math.max(0, 1.57 - t);

  // Ease out over the final two frames of support.
  return 4.35 * (u > 0.1 ? u - 0.05 : 5 * u * u);
}

/** The four shoes in bind order, right then left, fore then hind. Measure the actual sole after skinning.
 * Restore the source transforms before each sample because the mixer skips unchanged tracks on a scrub.
 */
function contacts(model, shoes) {
  const { position } = shoes.geometry.attributes;

  const feet = ['FrontLegR', 'FrontLegL', 'BackLegR', 'BackLegL'].map((name) => {
    const ik = model.getObjectByName('IK' + name);
    const shin = model.getObjectByName(name.replace('Leg', 'LowerLeg'));

    return { ik, shin, vertices: [], ankle: ik.position.clone(), knee: shin.position.clone() };
  });

  for (const i of new Set(shoes.geometry.index.array)) {
    const index = Number(position.getX(i) > 0) + 2 * Number(position.getY(i) > 0);
    feet[index].vertices.push(i);
  }

  const point = new THREE.Vector3(),
    box = new THREE.Box3(),
    local = new THREE.Matrix4(),
    delta = new THREE.Vector3();

  const inverse = new THREE.Matrix3(),
    basis = new THREE.Matrix3();

  const poll = model.getObjectByName('Neck2'),
    tail = model.getObjectByName('Tail3');

  const neckRotation = poll.quaternion.clone(),
    tailRotation = tail.quaternion.clone();

  const axis = new THREE.Vector3(),
    rotation = new THREE.Quaternion();

  /** Rotate about the horse's lateral axis, independent of the orientation of the parent joint. */
  function bend(bone, angle) {
    axis
      .set(1, 0, 0)
      .applyMatrix3(basis)
      .transformDirection(local.copy(bone.parent.matrixWorld).invert());
    bone.quaternion.premultiply(rotation.setFromAxisAngle(axis, angle));
  }

  function move(bone, y, z) {
    inverse.setFromMatrix4(bone.parent.matrixWorld).invert();
    delta.set(0, y, z).applyMatrix3(basis).applyMatrix3(inverse);
    bone.position.add(delta);
  }

  /** `grip` is how much of the halt is showing. Below 1 the feet are held that much less, so a leg still galloping is not pulled out of shape. */
  return function plant(mixer, gallop, halt, rest, grip = 1) {
    for (const f of feet) {
      f.ik.position.copy(f.ankle);
      f.shin.position.copy(f.knee);
    }

    poll.quaternion.copy(neckRotation);
    tail.quaternion.copy(tailRotation);
    mixer.update(0);
    neckRotation.copy(poll.quaternion);
    tailRotation.copy(tail.quaternion);
    model.updateWorldMatrix(true, true);
    basis.setFromMatrix4(model.matrixWorld);

    // Lift through the poll on descent. Let the tail follow the stop a fraction of a stride later.
    if (halt > 0.1) {
      bend(poll, -0.31 * smoothstep(halt, 0.76, 1.12) * (1 - smoothstep(halt, 1.2, 1.55)));
      bend(
        tail,
        0.28 *
          Math.sin(10 * (halt - 0.9)) *
          smoothstep(halt, 0.85, 1.18) *
          (1 - smoothstep(halt, 1.36, 1.95)),
      );
    } else if (gallop)
      bend(tail, 0.12 * gallop[0] * Math.sin(((gallop[1] * 24) / 14) * 2 * Math.PI));
    local.copy(model.matrixWorld).invert().multiply(shoes.matrixWorld);
    feet.forEach((f, i) => {
      f.ankle.copy(f.ik.position);
      f.knee.copy(f.shin.position);
      box.makeEmpty();

      for (const j of f.vertices)
        box.expandByPoint(shoes.getVertexPosition(j, point).applyMatrix4(local));

      const height = box.min.y,
        centre = box.getCenter(point).z;

      const support = 1 - smoothstep(height, 0.025, 0.17);

      let travel = 0,
        lift = 0;

      // Each plant spans a short part of the 14-frame cycle. The forefeet straddle its seam.
      if (gallop?.[0]) {
        const [weight, seconds] = gallop;
        const phase = THREE.MathUtils.euclideanModulo(seconds * 24 + 3.5, 14) - 3.5;
        const frame = i >= 2 && phase < 0 ? phase + 14 : phase;
        const target = [0.89, 1.98, 3.2, 4.28][i] - frame * 0.5;
        travel = weight * support * THREE.MathUtils.clamp(target - centre, -0.32, 0.32);
      }

      // The original halt slides both forefeet forward. Plant them and let the hind pair finish in sequence.
      const stop = halt ? grip * smoothstep(halt, 0.94, 1.17) : rest;
      const stagger = [-0.1, 0.035, 0.14, 0][i];

      if (stop) {
        const t = halt || 1.71,
          end = (i < 2 ? 1.44 : -1.68) + stagger;

        const step = smoothstep(t, i === 2 ? 1.19 : 1.28, i === 2 ? 1.39 : 1.56);
        const start = i === 2 ? -1.45 : -1.03;
        const plant = i < 2 ? end : lerp(start, end, step);
        travel += stop * (plant + remaining(t) - centre);

        if (i >= 2) lift = 0.17 * Math.sin(Math.PI * step);
      }

      const rise = (0.005 - height) * support + lift;
      move(f.ik, rise, travel);
      move(f.shin, rise * 0.55, travel * 0.58);
    });
  };
}

export { contacts, remaining };
