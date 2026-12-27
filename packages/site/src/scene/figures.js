/** The fences: uprights and rails, in model units (the horse is 4.8 tall and faces +Z). */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const RAIL_HEIGHT = 2.05;

const RAIL_RADIUS = 0.15;

const RAIL_LENGTH = 5.4;

const RAIL_Z = 0.27; // the rail rests in front of the uprights, on two pegs

const POST_X = 2.4;

/** One turned porcelain upright: a foot that flares into a slim post with a soft round top. */
function postGeometry(segments) {
  const profile = [
    [0, 0],
    [0.56, 0],
    [0.6, 0.04],
    [0.58, 0.09],
    [0.42, 0.15],
    [0.24, 0.28],
    [0.15, 0.55],
    [0.125, 1.0],
    [0.115, 1.8],
    [0.11, 2.55],
    [0.115, 2.7],
    [0.16, 2.78],
    [0.175, 2.85],
    [0.15, 2.92],
    [0.07, 2.97],
    [0, 2.98],
  ];

  const curve = new THREE.SplineCurve(profile.map(([r, y]) => new THREE.Vector2(r, y)));

  const points = curve
    .getPoints(segments > 20 ? 64 : 20)
    .map((p) => new THREE.Vector2(Math.max(0, p.x), Math.max(0, p.y)));

  return new THREE.LatheGeometry(points, segments);
}

/** The small peg the rail rests on. It points forward along Z, the way the horse travels, so a knock pushes the rail off. */
function pegGeometry() {
  return new THREE.CapsuleGeometry(0.05, 0.17, 6, 14)
    .rotateX(Math.PI / 2)
    .translate(0, RAIL_HEIGHT - RAIL_RADIUS - 0.05, 0.14);
}

/** What never falls: two uprights. Nothing ties them together, so without its rail a fence is only a gap. */
function standardsGeometry(segments = 48) {
  return mergeGeometries(
    [-1, 1].flatMap((side) =>
      [postGeometry(segments), pegGeometry()].map((part) => part.translate(side * POST_X, 0, 0)),
    ),
  );
}

/** A round pole along X with soft ends. Vertex colors paint the bands: vivid, white, vivid... They are cut at a slant, so a rolling pole is seen to turn. */
function railGeometry(vivid, plain, bands = 5, segments = 40) {
  const r = RAIL_RADIUS,
    half = RAIL_LENGTH / 2,
    profile = [];

  for (let i = 0; i <= 6; i++) {
    const a = ((i / 6) * Math.PI) / 2;
    profile.push([Math.sin(a) * r, -half + r * 0.6 - Math.cos(a) * r * 0.6]);
  }

  const straight = half - r * 0.6;

  // Two rings at every band edge keep the paint line crisp.
  for (let b = 1; b < bands; b++) {
    const y = -straight + (2 * straight * b) / bands;
    profile.push([r, y - 0.002], [r, y + 0.002]);
  }

  for (let i = 6; i >= 0; i--) {
    const a = ((i / 6) * Math.PI) / 2;
    profile.push([Math.sin(a) * r, half - r * 0.6 + Math.cos(a) * r * 0.6]);
  }

  const g = new THREE.LatheGeometry(
    profile.map(([x, y]) => new THREE.Vector2(x, y)),
    segments,
  );

  g.deleteAttribute('uv');

  const pos = g.attributes.position,
    colors = new Float32Array(pos.count * 3);

  for (let i = 0; i < pos.count; i++) {
    const band = Math.min(
      bands - 1,
      Math.max(0, Math.floor(((pos.getY(i) + straight) / (2 * straight)) * bands)),
    );

    (band % 2 ? plain : vivid).toArray(colors, i * 3);
    const ring = i % profile.length;

    if (ring > 6 && ring < profile.length - 7) pos.setY(i, pos.getY(i) + 1.1 * pos.getX(i));
  }

  g.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  return g.rotateZ(Math.PI / 2);
}

export { RAIL_HEIGHT, RAIL_RADIUS, RAIL_LENGTH, RAIL_Z, standardsGeometry, railGeometry };
