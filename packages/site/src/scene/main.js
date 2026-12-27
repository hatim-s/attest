/**
 * Ties the page to the set. The whole story is one function of the scroll position: which moment of the run, which camera,
 * which text, which labels. Load time only adds the small life of a horse that is waiting.
 */
import { createStage } from './stage.js';
import { TALL, read, shotAt } from './shots.js';
import {
  CLEARED,
  FIRST,
  PROUD_AT,
  REST,
  SECOND,
  STOPPED,
  TOUCHED,
  WAIT,
  clearRound,
  fallenRail,
  liftedRail,
  railUp,
  run,
} from './motion.js';

import { createPicker } from '../../../web/src/appearance/picker.js';
import { defaultTheme, defaultFont, palettes, fonts } from '../../../web/src/appearance/choices.js';

const root = document.documentElement;

const syncPicker = createPicker(
  document.querySelector('.appearance'),
  palettes,
  (theme) => {
    location.hash = theme + '/' + root.dataset.font;
  },
  (font) => {
    location.hash = root.dataset.theme + '/' + font;
  },
);

/** Old palette-only links retain their original lettering. A full link fixes both choices. */
function readTheme() {
  const [colorName, fontName] = location.hash.slice(1).split('/');
  const theme = palettes.find((name) => name === colorName) ?? defaultTheme;
  const original = { celadon: 'besley', delft: 'geist', garnet: 'bodoni' };
  const font = fonts.find((name) => name === fontName) ?? original[theme] ?? defaultFont;
  root.dataset.theme = theme;
  root.dataset.font = font;
  syncPicker(theme, font);
  const styles = getComputedStyle(root);
  const color = (name) => styles.getPropertyValue('--' + name).trim();
  document.querySelector('meta[name="theme-color"]').content = color('ground');

  return {
    ground: color('ground'),
    horse: color('horse'),
    rail: color('rail'),
    post: color('post'),
    shadow: color('floor-shadow'),
  };
}

let palette = readTheme();

let repaint;

document.querySelector('.name').addEventListener('click', (event) => {
  event.preventDefault();
  window.scrollTo(0, 0);
});

addEventListener('hashchange', () => {
  const next = readTheme();
  repaint?.(next.ground !== palette.ground ? next : undefined);
  palette = next;
});

/* The score. Positions are screens of scroll. index.html gives the story one screen more than its length, to end on. */
const LENGTH = 7.3;

const HIT = 2.2; // the hoof meets the rail

const AGAIN = 5.96; // the finished horse has left the frame, the rail is back up, and the same horse is due on the left

const RUN = [
  [0.05, 0],
  [1.1, CLEARED],
  [HIT - 0.15, TOUCHED - 0.17],
  [HIT, TOUCHED - 0.036],
  [2.68, TOUCHED + 0.02],
  [2.83, TOUCHED + 0.2],
  [3.22, TOUCHED + 0.92],
  [3.55, STOPPED],
];

const RAIL = [
  [5.66, 0],
  [AGAIN, 1],
];

const ROUND = [
  [6.84, 0.78],
  [7.23, PROUD_AT],
]; // from AGAIN on, see due()

const CAMERA = [
  [0, 'stand'],
  [0.34, 'away'],
  [1.1, 'first'],
  [1.55, 'away'],
  [HIT, 'touch'],
  [2.66, 'around'],
  [2.98, 'leave'],
  [3.52, 'halt'],
  [4.05, 'halt'],
  [4.83, 'whole'],
  [5.5, 'whole'],
  [AGAIN, 'second'],
  [6.6, 'second'],
  [7.2, 'proud'],
];

/** From where to where each text is up. The first one is ordinary content and simply scrolls away. */
const TEXTS = [
  [0.58, 1.62],
  [HIT, 2.7],
  [3.44, 4.05],
  [4.83, 5.48],
  [5.79, 6.5],
  [6.92, LENGTH + 1],
];

/**
 * The labels: what they say, the place on the track they belong to, and when they are up. During the run a label stands
 * beside the near post, or between the posts where there is no room beside it. In the whole picture it lies on the floor under the thing it names, at x, z from it.
 */
const NAMES = [
  ['search_docs', FIRST, [1, 1.9], [4.86, 5.48], [-1.7, 3]],
  ['policy_check', SECOND, [2.08, 2.6], [4.9, 5.48], [-3, 5]],
  ['respond', REST, null, [4.94, 5.48], [1.6, 3.2]],
];

// Without motion there are seven composed pictures, one per scene, and the places where one gives way to the next.
const STILLS = [0, 1.1, 2.45, 3.8, 5.2, AGAIN, LENGTH],
  EDGES = [0.6, 1.75, 3.1, 4.45, 5.7, 6.5];

const LIFE = 4 * WAIT; // seconds the waiting horse stays alive before it, and the graphics card, get some rest

const FADE = 0.18; // seconds a text or a label takes to come up or go

const still = matchMedia('(prefers-reduced-motion: reduce)'),
  tall = matchMedia(TALL);

const canvas = document.querySelector('canvas'),
  story = document.querySelector('main'),
  opening = document.querySelector('.opening .copy');

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const within = (at, [from, to]) => at >= from && at < to;

/** When the second round has to start, in seconds from take-off, for the horse to be just out of sight. A wider window sees further back. */
const due = (aspect) =>
  tall.matches ? 0.47 - 2 * aspect : -0.8 - 0.65 * Math.max(0, aspect - 1.6);

/** Map the scroll position to the camera, the horse and the visible copy. */
async function start() {
  const small = Math.min(innerWidth, innerHeight) < 600;
  const initial = palette;

  const stage = await createStage(canvas, {
    palette,
    fences: [FIRST, SECOND],
    quality: small ? 0.5 : 1,
  });

  if (initial !== palette) stage.recolor(palette);
  const texts = [...document.querySelectorAll('.scene')].map((element) => ({ element, level: 0 }));

  const labels = NAMES.map(([name, z, near, far, under]) => {
    const element = Object.assign(document.createElement('div'), {
      className: 'step',
      textContent: name,
    });

    element.setAttribute('aria-hidden', 'true'); // the texts say the same names in order
    document.body.append(element);

    return { element, level: 0, z, near, far, under };
  });

  const words = [...texts, ...labels];

  let last = 0,
    frame = 0,
    life = 0;

  let screen = 1,
    column = 0,
    clear = 0; // the height of one screen, where the text column ends, when the opening text has gone

  let scroll = scrollY; // follows the page's scroll with a little weight

  /** Measure in stable viewport units so mobile browser controls can move. */
  function measure() {
    // Not the window's height: on phones that changes while the browser's bars slide away, and the horse would hiccup.
    screen = story.offsetHeight / (LENGTH + 1);
    stage.resize(
      document.documentElement.clientWidth,
      canvas.clientHeight,
      Math.min(devicePixelRatio, 2),
    );
    const { top, right } = texts[0].element.getBoundingClientRect();
    column = tall.matches ? 0 : right;
    clear = (opening.lastElementChild.getBoundingClientRect().bottom + scrollY - top) / screen;
    wake();
  }

  /** Compose one frame and project each label onto its fence. */
  function draw() {
    const now = scroll / screen,
      stop = EDGES.filter((edge) => now >= edge).length;

    const at = still.matches ? STILLS[stop] : now;

    const t = read(RUN, at),
      width = canvas.clientWidth,
      height = canvas.clientHeight;

    const pose =
      at >= AGAIN
        ? clearRound(read([[AGAIN, due(width / height)], ...ROUND], at))
        : run(t, still.matches ? 0 : life);

    const shot = shotAt(at, CAMERA, pose.z, { tall: tall.matches, width, height });
    stage.draw({
      shot,
      pose,
      rails: [railUp(FIRST), at < RAIL[0][0] ? fallenRail(t) : liftedRail(read(RAIL, at))],
    });

    texts.forEach((text, i) => {
      text.on = still.matches ? stop === i + 1 : within(at, TEXTS[i]);
    });
    // The opening text moves with the page itself, a little ahead of the story. The next one keeps out of its way.
    texts[0].limit = clamp((scrollY / screen - clear) / 0.08, 0, 1);
    // One picture fades into the next, so nothing travels.
    const gap = Math.min(...EDGES.map((edge) => Math.abs(now - edge)));
    canvas.style.opacity = still.matches ? clamp(gap / 0.12, 0, 1) : '';

    for (const label of labels) {
      const { element, z, near, far, under } = label,
        whole = at > 4,
        width = element.offsetWidth;

      const [x, y] = whole
        ? stage.project(under[0], 0, z + under[1])
        : tall.matches
          ? stage.project(0, 0.75, z)
          : stage.project(-2.4, 1, z);

      const edge = canvas.clientWidth - width - 16;
      // Keep the middle label clear of the finish on narrow screens.
      const middle = x - width / 2 - (whole && tall.matches && z === SECOND ? 18 : 0);
      const left = whole ? clamp(middle, 16, edge) : tall.matches ? middle : x - width - 26;
      // A label never comes near the text, and never hangs over the edge of the window.
      const fits = whole || (left > column + 12 && left <= edge);
      label.on =
        fits && within(at, (whole ? far : near) ?? [0, 0]) && !(still.matches && gap < 0.12);
      const baseline = whole && tall.matches && z === REST ? y + 9 : y;
      element.style.transform = `translate(${left.toFixed(1)}px, ${baseline.toFixed(1)}px) translateY(-50%)`;
    }
  }

  /**
   * Move every text and label toward where it should be. Returns whether any of them is still on its way. Scrolling hurries
   * them along, so none is caught by the scene that comes after it.
   */
  function fade(dt, scrolled) {
    const step = dt / FADE + scrolled / screen / 0.12;
    let moving = false;

    for (const word of words) {
      const goal = word.on ? 1 : 0,
        level =
          goal > word.level ? Math.min(goal, word.level + step) : Math.max(goal, word.level - step);

      word.level = level;
      word.element.style.opacity = Math.min(level, word.limit ?? 1);
      word.element.classList.toggle('up', level > 0);
      moving ||= level !== goal;
    }

    return moving;
  }

  /** Draw only while something is moving. Everything is timed in seconds, so the frame rate does not matter. */
  function tick(time) {
    frame = 0;

    const dt = Math.min(0.05, (time - last) / 1000 || 0.016),
      goal = clamp(scrollY, 0, LENGTH * screen),
      before = scroll;

    last = time;
    scroll += (goal - scroll) * (still.matches ? 1 : 1 - Math.exp(-dt * 9));

    if (Math.abs(goal - scroll) < 0.4) scroll = goal;
    const waiting = !still.matches && scroll < RUN[0][0] * screen && life < LIFE;

    if (waiting) life = Math.min(LIFE, life + dt);
    draw();

    if (fade(dt, Math.abs(scroll - before)) || waiting || scroll !== goal) wake();
  }

  function wake() {
    if (frame || document.hidden) return;

    if (performance.now() - last > 100) last = performance.now();
    frame = requestAnimationFrame(tick);
  }

  /** Any sign of the reader brings the waiting horse back to life. */
  function greet() {
    if (life >= LIFE) {
      life = 0;
      wake();
    }
  }

  repaint = (next) => {
    if (next) stage.recolor(next);
    measure();
    document.fonts.ready.then(measure);
  };

  root.classList.add('live');
  measure();
  addEventListener(
    'scroll',
    () => {
      greet();
      wake();
    },
    { passive: true },
  );
  addEventListener('pointermove', greet, { passive: true });
  addEventListener('resize', measure);
  document.addEventListener('visibilitychange', wake);
  still.addEventListener('change', wake);
  document.fonts?.ready.then(measure);
}

// Without WebGL the page is still a complete text page.
start().catch((error) => {
  document.documentElement.classList.remove('live');
  canvas.remove();
  console.info('Showing the page without 3D:', error.message);
});
