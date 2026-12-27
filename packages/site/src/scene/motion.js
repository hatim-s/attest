/**
 * Where the horse and the rail are, as pure functions of time, so any moment reads the same forwards and backwards. One
 * straight track along +Z: the horse sets off, clears the first fence, knocks the second and halts. Then it takes the second
 * fence again, clean. Times are seconds of the horse's own life; main.js decides how fast the scroll runs through them.
 */
import * as THREE from 'three';
import { remaining } from './contact.js';
import { RAIL_HEIGHT, RAIL_LENGTH, RAIL_RADIUS, RAIL_Z } from './figures.js';

const { clamp, smoothstep, lerp } = THREE.MathUtils;

const GALLOP = 14 / 24,
  SPEED = 12,
  STRIDE = GALLOP * SPEED; // the hooves in the clip push back at about 12 units a second

const APEX = 0.78; // seconds into the jump clip at which the body is over the fence

const JUMP = 35 / 24; // length of the jump clip

const TOUCH = 0.66; // seconds into the jump clip at which the near foreleg has just knocked the rail off its peg

const TAKEOFF = -APEX * SPEED,
  LANDING = TAKEOFF + JUMP * SPEED;

/** The two fences. One whole stride fits between the landing and the next take-off, so the gallop never has to skip. */
const FIRST = 0,
  SECOND = FIRST + JUMP * SPEED + STRIDE;

/** Smooth hump: 0 at a and b, 1 halfway. */
const hump = (t, a, b) => (t <= a || t >= b ? 0 : Math.sin(((t - a) / (b - a)) * Math.PI) ** 2);

/** Distance covered by a changing speed, as a function of time. Beyond the last sample it carries on at the last speed. */
function travel(speedAt, seconds) {
  const dt = 1 / 480,
    table = [0],
    last = speedAt(seconds);

  while (table.length <= seconds / dt)
    table.push(table.at(-1) + dt * speedAt((table.length - 0.5) * dt));

  return (t) => {
    if (t >= seconds) return table.at(-1) + (t - seconds) * last;

    const at = Math.max(0, t) / dt,
      i = Math.min(table.length - 2, Math.floor(at));

    return lerp(table[i], table[i + 1], at - i);
  };
}

/** Gallop up to a fence, over it and on. d is the distance past the fence, rise is how much higher than the clip it jumps. */
function overFence(d, rise) {
  if (d < TAKEOFF || d >= LANDING)
    return { mix: [['Gallop', (d < TAKEOFF ? d - TAKEOFF : d - LANDING) / SPEED, 1]], y: 0 };

  const clip = (d - TAKEOFF) / SPEED,
    join = smoothstep(clip, 0, 0.07) * (1 - smoothstep(clip, 1.39, JUMP));

  return {
    mix: [
      ['Gallop_Jump', clip, join],
      ['Gallop', clip < 0.7 ? clip : clip - JUMP, 1 - join],
    ],
    y: rise * hump(clip, 0.36, 1.2),
  };
}

/* ---- The run. t is seconds after it sets off. ---- */

// From standing: one walking step to get the legs moving, then a push off the hind legs into the first strides.
const WALK = 2.6,
  STEADY = 1.2;

const setOff = travel(
  (t) => WALK * smoothstep(t, 0, 0.25) + (SPEED - WALK) * smoothstep(t, 0.3, STEADY),
  STEADY,
);

// Seconds into the walking clip at which it sets off. With whole strides to the first take-off this drags the hooves least.
const FIRST_STEP = 0.583;

/** Where it stands at first. */
const START = FIRST + TAKEOFF - 2 * STRIDE;

const whenAt = (z) => STEADY + (z - START - setOff(STEADY)) / SPEED;

const CLEARED = whenAt(FIRST); // over the first fence

const TOUCHED = whenAt(SECOND + TAKEOFF + TOUCH * SPEED); // the hoof meets the second rail

const HALT = 1.16; // from here on the halt clip has all four feet to put down

const PACE = 0.8; // the halt plays a little slower than life

// Between the landing and the halt: one stride, up to the point in it where all four legs are closest to the halt clip.
const BRAKING = STRIDE - 2.35;

const LANDED = TOUCHED + JUMP - TOUCH;

const slowing = (() => {
  // The speed depends on the distance left, so solve for how long the braking takes.
  const end = 4.35 * PACE,
    at = (part) => lerp(SPEED, end, smoothstep(part, 0.1, 1) * 0.92);

  let seconds = 0,
    way = 0;

  const speeds = [];

  while (way < BRAKING) {
    const v = at(way / BRAKING);
    speeds.push(v);
    way += v / 480;
    seconds += 1 / 480;
  }

  return {
    seconds,
    z: travel((t) => speeds[clamp(Math.floor(t * 480), 0, speeds.length - 1)], seconds),
  };
})();

const HALTING = LANDED + slowing.seconds;

const REST = SECOND + LANDING + BRAKING + remaining(HALT); // where it ends up standing

const STOPPED = HALTING + (2.2 - HALT) / PACE;

/** The run with the mistake. life is the time the horse has stood waiting, which only matters before it sets off. */
function run(t, life = 0) {
  if (t < STEADY) {
    const z = START + setOff(t),
      waiting = 1 - smoothstep(t, 0, 0.28),
      gallop = smoothstep(t, 0.3, 0.7);

    return {
      mix: [
        ['Idle', life % WAIT, waiting],
        ['Walk', FIRST_STEP + (z - START) / 2.8, (1 - waiting) * (1 - gallop)],
        ['Gallop', (z - FIRST - TAKEOFF) / SPEED, (1 - waiting) * gallop],
      ],
      // The push lifts it a little, so the leg that has to come forward out of turn clears the floor.
      z,
      y: 0.12 * hump(t, 0.28, 0.76),
      ...waitingPose(life, waiting),
    };
  }

  if (t < LANDED) {
    const z = START + setOff(t);

    return z < SECOND + TAKEOFF
      ? { z, ...overFence(z - FIRST, 0.9) }
      : { z, ...overFence(z - SECOND, -0.12) };
  }

  const clip = HALT + (t - HALTING) * PACE,
    join = smoothstep(clip, HALT - 0.12, HALT + 0.05),
    settle = smoothstep(clip, 1.35, 1.68);

  const z = t < HALTING ? SECOND + LANDING + slowing.z(t - LANDED) : REST - remaining(clip);

  return {
    mix: [
      ['Gallop', (z - SECOND - LANDING) / SPEED, 1 - join],
      ['Jump_toIdle', clip, join - settle],
      ['Idle', 0.85 - 0.65 * smoothstep(clip, 1.58, 2.2), settle],
    ],
    z,
    prick: 0.35 * settle,
  };
}

/** Small signs of life while it waits: one ear, and the head a few degrees after it. The clip has the breath and a shifted hoof. */
const WAIT = 10 / 3; // length of the waiting clip. Everything here starts and ends at zero, so it can stop after any round

function waitingPose(life, amount) {
  const t = life % WAIT;

  return {
    prick: amount * (0.35 - 0.75 * (hump(t, 1.0, 1.28) + hump(t, 1.3, 1.62))),
    look: amount * 0.07 * hump(t, 0.7, 3.1),
  };
}

/* ---- The rail that falls ---- */

const X = new THREE.Vector3(1, 0, 0),
  Y = new THREE.Vector3(0, 1, 0),
  Z = new THREE.Vector3(0, 0, 1);

/** A rail with its middle at x, y, z. yaw turns it on the floor, tilt lifts one end, roll spins it about its own length. */
const railAt = (x, y, z, yaw = 0, tilt = 0, roll = 0) => ({
  x,
  y,
  z,
  q: new THREE.Quaternion()
    .setFromAxisAngle(Y, yaw)
    .multiply(new THREE.Quaternion().setFromAxisAngle(Z, tilt))
    .multiply(new THREE.Quaternion().setFromAxisAngle(X, roll)),
});

const railUp = (z) => railAt(0, RAIL_HEIGHT, z + RAIL_Z);

/** The knock itself: the near end is swept forward and down off its peg while the far end is still on the other. part runs 0 to 1. */
const KNOCK = { from: -0.036, yaw: 0.145, tilt: 0.07 },
  PEG = RAIL_LENGTH / 2 - 0.3;

const knocked = (part) => {
  const yaw = KNOCK.yaw * part,
    tilt = KNOCK.tilt * part;

  return railAt(
    PEG * (1 - Math.cos(yaw) * Math.cos(tilt)),
    RAIL_HEIGHT - PEG * Math.sin(tilt),
    SECOND + RAIL_Z + PEG * Math.sin(yaw) * Math.cos(tilt),
    yaw,
    tilt,
  );
};

/** Then it drops, bounces, rolls a little, turning exactly as far as it travels, and lies still beside its fence. Height is a plain bounce for each end. */
const LIES = 1.5,
  SLEW = 0.42; // seconds after the knock until it lies still, and at what angle

const fall = (() => {
  const from = knocked(1),
    dip = (Math.sin(KNOCK.tilt) * RAIL_LENGTH) / 2,
    hz = 240,
    dt = 1 / hz,
    frames = [];

  const ends = [
    { y: from.y - dip, v: -3 },
    { y: from.y + dip, v: -1.6 },
  ];

  let { x, z } = from,
    turned = 0;

  for (let i = 0; i <= LIES * hz; i++) {
    const t = i * dt,
      step = dt * 1.6 * (1 - smoothstep(t, 0.3, LIES)),
      yaw = lerp(KNOCK.yaw, SLEW, smoothstep(t, 0, 1.2));

    frames.push([z, x, yaw, turned, ends[0].y, ends[1].y]);
    z += step;
    x += step * Math.tan(yaw) * 0.5;
    turned += step / Math.cos(yaw) / RAIL_RADIUS;

    for (const e of ends) {
      e.v -= 21 * dt;
      e.y += e.v * dt;

      if (e.y < RAIL_RADIUS) {
        e.y = RAIL_RADIUS;
        e.v = e.v < -0.9 ? -0.36 * e.v : 0;
      }
    }
  }

  return { hz, frames };
})();

/** The second rail during the run. t is the same clock as in run(). */
function fallenRail(t) {
  const since = t - TOUCHED;

  if (since <= 0) return knocked(clamp(1 - since / KNOCK.from, 0, 1));

  const at = clamp(since * fall.hz, 0, fall.frames.length - 1),
    i = Math.min(fall.frames.length - 2, Math.floor(at));

  const [z, x, yaw, turned, left, right] = fall.frames[i].map((v, k) =>
    lerp(v, fall.frames[i + 1][k], at - i),
  );

  return railAt(x, (left + right) / 2, z, yaw, Math.asin((right - left) / RAIL_LENGTH), turned);
}

/** Somebody puts it back: up in an arc onto its cups. part runs from 0, on the floor, to 1. */
function liftedRail(part) {
  const down = fallenRail(1e3),
    up = railUp(SECOND),
    over = smoothstep(part, 0.15, 0.95);

  return {
    x: lerp(down.x, 0, over),
    y: lerp(down.y, up.y, smoothstep(part, 0, 0.8)) + 0.35 * hump(part, 0.3, 1),
    z: lerp(down.z, up.z, over),
    q: down.q.clone().slerp(up.q, over),
  };
}

/* ---- The second try ---- */

const BRAKE = 1.025; // the landing slows it from here, in the air, so the planted forefeet carry the halt

const PROUD = SECOND + (BRAKE - APEX) * SPEED + (HALT - BRAKE) * 8.175 + remaining(HALT); // where it stands in the end

const PROUD_AT = 1.9;

/** Over the second fence, high, and straight to the stand. t is seconds after take-off. */
function clearRound(t) {
  if (t < 0) return { mix: [['Gallop', t, 1]], z: SECOND + TAKEOFF + t * SPEED };
  const u = clamp((t - BRAKE) / (HALT - BRAKE), 0, 1);

  const z =
    t >= HALT
      ? PROUD - remaining(t)
      : SECOND + (t - APEX) * SPEED - Math.max(0, t - BRAKE) * 3.825 * u;

  const enter = smoothstep(t, 0, 0.075),
    settle = smoothstep(t, 1.35, 1.68);

  return {
    mix: [
      ['Gallop', t, 1 - enter],
      ['Jump_toIdle', t, enter - settle],
      ['Idle', 0.85 - 0.65 * smoothstep(t, 1.58, PROUD_AT), settle],
    ],
    z,
    y: 0.9 * hump(t, 0.36, 1.14),
    prick: 0.35 * settle,
  };
}

export {
  FIRST,
  CLEARED,
  TOUCHED,
  REST,
  STOPPED,
  run,
  WAIT,
  railUp,
  fallenRail,
  liftedRail,
  PROUD,
  PROUD_AT,
  clearRound,
  SECOND,
};
