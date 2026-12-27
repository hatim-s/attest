/** What the glaze reflects. */
import * as THREE from 'three';

const CARDS = [
  { at: [-12, 10, -3], size: [32, 4.6], gain: 4.6 }, // the long one that draws the line of the back
  { at: [-13, 2, 13], size: [3, 13], gain: 2.7 }, // face and chest
  { at: [-15, -4, -10], size: [6, 16], gain: 1.0 },
  { at: [4, 14, 2], size: [7, 20], gain: 2.25 },
  { at: [12, 6, 10], size: [3, 10], gain: 3.6 },
];

/** Soft boxes as glowing cards. Only reflections see them. The lower half is the floor color, so bellies pick up the floor. */
function studioReflections(renderer, ground) {
  const room = new THREE.Scene();

  const wall = (color, gain) =>
    new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(gain),
      side: THREE.DoubleSide,
      toneMapped: false,
    });

  const upper = new THREE.Mesh(
    new THREE.SphereGeometry(20, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2),
    wall(ground, 0.34),
  );

  const lower = new THREE.Mesh(
    new THREE.SphereGeometry(20, 32, 16, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2),
    wall(ground, 0.42),
  );

  room.add(upper, lower);

  for (const { at, size, gain } of CARDS) {
    const card = new THREE.Mesh(new THREE.PlaneGeometry(...size), wall('#ffffff', gain));
    card.position.set(...at);
    card.lookAt(0, 0, 0);
    room.add(card);
  }

  const pmrem = new THREE.PMREMGenerator(renderer);
  const reflections = pmrem.fromScene(room, 0.012);
  pmrem.dispose();

  for (const card of room.children) {
    card.geometry.dispose();
    card.material.dispose();
  }

  return reflections;
}

export { studioReflections };
