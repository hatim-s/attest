/**
 * The camera, as a short list of named framings and the scroll positions at which it reaches them. Every framing exists
 * twice: wide, with the text in a column on the left, and tall, with the text on top and the set below it. index.html
 * switches on the same media query.
 */
import * as THREE from 'three';
import { PROUD, SECOND } from './motion.js';

const { clamp } = THREE.MathUtils;

const TALL = '(max-aspect-ratio: 1/1)';

const WIDE_ASPECT = 1.6; // the wide framings are composed at this shape

/**
 * An ordinary orbit around a point on the track. z is where on the track and up how high. az -90 sees the horse in profile
 * running to the right, 0 faces it. right and down move the picture in the frame, in fractions of it. With ride 1, z is
 * measured from the horse and the camera travels along with it. The shadows are drawn inside a rectangle on the floor:
 * floor is half its length along the track, side half its width, and its middle lies behind z by so much.
 */
const SHOTS = {
  wide: {
    stand: {
      ride: 1,
      z: 0.1,
      up: 2.2,
      az: -67,
      el: 6.5,
      dist: 20.5,
      right: 0.2,
      down: 0.13,
      floor: 15,
      side: 15,
      behind: 0,
    },
    away: {
      ride: 1,
      z: -0.9,
      up: 2.5,
      az: -69,
      el: 7,
      dist: 23.5,
      right: 0.21,
      down: 0.12,
      floor: 17,
      side: 15,
      behind: 0,
    },
    first: {
      ride: 1,
      z: 0,
      up: 3.1,
      az: -68,
      el: 6,
      dist: 23.5,
      right: 0.22,
      down: 0.09,
      floor: 18,
      side: 15,
      behind: 0,
    },
    touch: {
      ride: 1,
      z: 1,
      up: 2.7,
      az: -78,
      el: 3,
      dist: 17.4,
      right: 0.23,
      down: 0.05,
      floor: 14,
      side: 14,
      behind: 0,
    },
    around: {
      ride: 1,
      z: 1,
      up: 2.6,
      az: -53,
      el: 1,
      dist: 15.4,
      right: 0.235,
      down: 0.07,
      floor: 14,
      side: 14,
      behind: 0,
    },
    leave: {
      ride: 1,
      z: 0.4,
      up: 2.6,
      az: -62,
      el: 4,
      dist: 18.5,
      right: 0.215,
      down: 0.09,
      floor: 16,
      side: 15,
      behind: 0,
    },
    halt: {
      ride: 1,
      z: 0.4,
      up: 2.45,
      az: -82,
      el: 5,
      dist: 15.6,
      right: 0.2,
      down: 0.1,
      floor: 14,
      side: 14,
      behind: 0,
    },
    whole: {
      ride: 1,
      z: 0,
      up: 0,
      az: -37,
      el: 32,
      dist: 65,
      right: 0.39,
      down: 0.2,
      floor: 28,
      side: 12,
      behind: 17,
    },
    second: {
      ride: 0,
      z: SECOND + 1,
      up: 3,
      az: -66,
      el: 7,
      dist: 22.5,
      right: 0.17,
      down: 0.09,
      floor: 17,
      side: 15,
      behind: 0,
    },
    proud: {
      ride: 0,
      z: PROUD - 1,
      up: 2.2,
      az: -57,
      el: 8,
      dist: 24,
      right: 0.2,
      down: 0.135,
      floor: 17,
      side: 15,
      behind: 0,
    },
  },
  tall: {
    stand: {
      ride: 1,
      z: 0,
      up: 2,
      az: -56,
      el: 10,
      dist: 35,
      right: -0.055,
      down: 0.2,
      floor: 15,
      side: 15,
      behind: 0,
    },
    away: {
      ride: 1,
      z: -0.6,
      up: 1.9,
      az: -57,
      el: 10,
      dist: 42,
      right: -0.05,
      down: 0.25,
      floor: 17,
      side: 15,
      behind: 0,
    },
    first: {
      ride: 1,
      z: 0.4,
      up: 3,
      az: -50,
      el: 8,
      dist: 42,
      right: 0,
      down: 0.22,
      floor: 18,
      side: 15,
      behind: 0,
    },
    touch: {
      ride: 1,
      z: 0.9,
      up: 2.7,
      az: -62,
      el: 4,
      dist: 35,
      right: 0.045,
      down: 0.235,
      floor: 14,
      side: 14,
      behind: 0,
    },
    around: {
      ride: 1,
      z: 1,
      up: 2.7,
      az: -38,
      el: 3,
      dist: 32,
      right: 0.02,
      down: 0.235,
      floor: 14,
      side: 14,
      behind: 0,
    },
    leave: {
      ride: 1,
      z: 0.3,
      up: 2.4,
      az: -56,
      el: 6,
      dist: 40,
      right: -0.01,
      down: 0.23,
      floor: 16,
      side: 15,
      behind: 0,
    },
    halt: {
      ride: 1,
      z: -0.4,
      up: 2.2,
      az: -56,
      el: 8,
      dist: 36,
      right: -0.01,
      down: 0.24,
      floor: 15,
      side: 15,
      behind: 0,
    },
    whole: {
      ride: 1,
      z: 0,
      up: 0,
      az: -18,
      el: 28,
      dist: 87,
      right: 0.2,
      down: 0.38,
      floor: 28,
      side: 12,
      behind: 17,
    },
    second: {
      ride: 0,
      z: SECOND + 0.5,
      up: 3,
      az: -40,
      el: 12,
      dist: 45,
      right: 0.08,
      down: 0.22,
      floor: 18,
      side: 15,
      behind: 0,
    },
    proud: {
      ride: 0,
      z: PROUD - 2.4,
      up: 1.9,
      az: -46,
      el: 12,
      dist: 46,
      right: -0.01,
      down: 0.25,
      floor: 17,
      side: 15,
      behind: 0,
    },
  },
};

/**
 * Read a value off [position, value] pairs along a smooth curve that never overshoots them (Fritsch-Carlson slopes): it comes
 * to rest wherever two neighbors agree and wherever the direction turns, which is what a hold and a change of mind need.
 */
function read(keys, at) {
  const last = keys.length - 1;

  if (at <= keys[0][0]) return keys[0][1];

  if (at >= keys[last][0]) return keys[last][1];
  const i = keys.findIndex(([y]) => y > at) - 1;

  const width = (k) => keys[k + 1][0] - keys[k][0] || 1e-6,
    rise = (k) => (keys[k + 1][1] - keys[k][1]) / width(k);

  const slope = (k) => {
    if (k === 0 || k === last) return k ? rise(last - 1) : rise(0);

    const a = rise(k - 1),
      b = rise(k);

    if (a * b <= 0) return 0;

    const wa = 2 * width(k) + width(k - 1),
      wb = width(k) + 2 * width(k - 1);

    return (wa + wb) / (wa / a + wb / b);
  };

  const h = width(i),
    u = (at - keys[i][0]) / h,
    v = 1 - u;

  return (
    v * v * (1 + 2 * u) * keys[i][1] +
    u * u * (3 - 2 * u) * keys[i + 1][1] +
    h * u * v * (v * slope(i) - u * slope(i + 1))
  );
}

/** cuts is a list of [scroll position, framing name], guide where on the track the horse is due. Returns the camera for a scroll position. */
function shotAt(at, cuts, guide, { tall, width, height }) {
  const set = SHOTS[tall ? 'tall' : 'wide'],
    shot = {};

  for (const k in set.stand)
    shot[k] = read(
      cuts.map(([y, name]) => [y, k === 'dist' ? Math.log(set[name][k]) : set[name][k]]),
      at,
    );
  shot.dist = Math.exp(shot.dist); // in equal steps of size, so a long way back does not start with a jump
  shot.z += shot.ride * guide;

  // A squarer window than the one these were composed for steps back until the same width fits.
  // In a wider one the picture moves toward the text, so what has been left behind does not come back into view.
  if (!tall) {
    shot.dist *= Math.max(1, (WIDE_ASPECT * height) / width);
    shot.right -= clamp((width / height - WIDE_ASPECT) * 0.09, 0, 0.06);
  } else {
    // On a short phone the text takes a larger share of the screen, so the set gets smaller and sits lower.
    const short = width < 600 ? clamp((780 - height) / 780, 0, 0.25) : 0;
    shot.dist *= 1 + short;
    shot.down += short * 0.055;
  }

  return shot;
}

export { TALL, read, shotAt };
