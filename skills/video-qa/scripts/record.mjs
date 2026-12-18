#!/usr/bin/env node
// Records one video per version of a scenario; with --full, also joins them into
// a single before/after film with title cards. See ../SKILL.md for the format.
import { chromium } from 'playwright-core';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const EXPECT_TIMEOUT_MS = 5000;
const ACTION_TIMEOUT_MS = 5000;
const NAVIGATION_TIMEOUT_MS = 30000;
const BANNER_HEIGHT = 56;
// A freeze this long (seconds) in a finished clip is a stuck-looking video: the run is INCOMPLETE.
const FREEZE_SECONDS = 2;
// A caption may hold the screen up to 2.5s plus its read pause; a freeze longer than this is stuck, shorter ones are reading holds.
const FREEZE_FAIL_SECONDS = 2.8;
const CAPTION_MAX_CHARS = 60;
const CARD_SECONDS = 3;
const FPS = 25;
// Magenta, rare on real pages, so a frame showing it at the edges really has the page drawn there.
const EDGE_MARKER = { css: '#ff00ff', size: 8 };
// Waits (page loads, checks polling for something) are cut from the video, keeping this much of each end.
const LOAD_EDGE_MS = 150;
const CHECK_EDGE_MS = 300;
// A check that waits longer than this to pass was waiting for the screen to load.
const LOADING_MS = 1000;
// How long an action's page load or fetch may take to start, and the network quiet that ends it.
const SETTLE_MS = 300;
// The longest an action waits for its fetch/XHR traffic, so a request that never ends (polling, a hung fetch) cannot stall a step.
const TRAFFIC_WAIT_MS = 2000;
// The recording is also read back as small grey frames, to find footage that shows nothing.
const SAMPLE = { width: 160, height: 90 };
// A frame is blank when under this share of it differs from its main shade: an empty page, or one with only a spinner.
const BLANK_SHARE = 0.005;
// The longest an unchanged screen stays in the video, varied so pauses are not all alike.
const STILL_MS = [1200, 1700];

const USAGE = 'usage: record.mjs <scenario.json> [output-dir] [--captions on|off] [--full] [--part name,name]';
const argv = process.argv.slice(2);
const fullAt = argv.findIndex((arg) => /^--full(=|$)/.test(arg));
const fullFlag = fullAt !== -1 && argv.splice(fullAt, 1)[0];
if (fullFlag && fullFlag !== '--full') {
  console.error(USAGE);
  process.exit(2);
}
let captionsFlag;
const flagAt = argv.findIndex((arg) => /^--captions(=|$)/.test(arg));
if (flagAt !== -1) {
  const [flag] = argv.splice(flagAt, 1);
  captionsFlag = flag.includes('=') ? flag.split('=')[1] : argv.splice(flagAt, 1)[0];
  if (!['on', 'off'].includes(captionsFlag)) {
    console.error(USAGE);
    process.exit(2);
  }
}
// --part records the named parts of a "parts" scenario again, then joins all of them.
const partAt = argv.indexOf('--part');
const redo = partAt === -1 ? [] : String(argv.splice(partAt, 2)[1] ?? '').split(',');
const [scenarioPath, outArg] = argv;
if (!scenarioPath) {
  console.error(USAGE);
  process.exit(2);
}

const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));
// Captions are off by default; "captions": true or --captions on turns them on (the flag wins).
// Without captions there is no caption strip and holds are shorter.
const CAPTIONS = captionsFlag ? captionsFlag === 'on' : scenario.captions === true;
const TRIM = scenario.trimWaits !== false;
// --full overrides the scenario's "full": it adds the combined film, the banner clips and side-by-side.
const FULL = Boolean(fullFlag) || scenario.full === true;
const outDir = resolve(outArg || join(dirname(resolve(scenarioPath)), 'video'));
const viewport = scenario.viewport || { width: 1280, height: 800 };
const PARTS = Array.isArray(scenario.parts) ? scenario.parts : null;
// In a joined film, a frozen stretch keeps this much and the rest is cut.
const FROZEN_KEEP_MS = 1500;
// A part may show this many blank frames (0.2s), and at a join this share of the picture may differ.
const BLANK_FRAMES = 5;
const JOIN_DIFF_SHARE = 0.02;
// The banner gets its own strip above the page. Captions are burned over the video at bottom centre.
const frame = { width: viewport.width, height: viewport.height + BANNER_HEIGHT };

// Human pacing: a visible cursor glides to each target, typing has an uneven rhythm,
// and there is a short varied pause before every action. "pace": "fast" turns it off.
const HUMAN = scenario.pace !== 'fast';
const jitter = (min, max) => min + Math.random() * (max - min);
const pause = (page, min, max) => (HUMAN ? page.waitForTimeout(jitter(min, max)) : null);
// Time to read a step's caption before acting, and to see its result after; a check shows PASS or FAIL, so it holds longer.
const READ_PAUSE_MS = CAPTIONS ? [100, 250] : [80, 200];
const HOLD_MS = { action: 350, check: 700 };
// The text a caption shows: no step number, no PASS or FAIL, no trailing period.
const plainCaption = (text) => String(text).split('\n')
  .map((line) => line.replace(/^\s*Step\s+\d+\s*\/\s*\d+\s*:\s*/i, '').trim())
  .filter((line) => line && !/^(PASS|FAIL)\b/i.test(line)).join(' ')
  .replace(/\s*\b(PASS|FAIL)\b:?/g, '').replace(/[.\s]+$/, '').trim();
// Reading time: about 60ms per character, at least 1.2s and at most 2.5s.
const captionHold = (text) => Math.min(2500, Math.max(1200, 60 * plainCaption(text).length));

// Headless recordings have no OS pointer, so draw the usual one: an arrow, a hand over what is clickable, an I-beam over text fields.
const svg = (width, height, body) => `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`)}")`;
const HAND = 'M5.5 13V2.8c0-2 3-2 3 0V10l1-.2c.3-1.5 2.8-1.3 2.9.2l.5.2c.6-1.2 2.7-1 2.8.5l.4.2c.8-1 2.6-.6 2.6 1V16'
  + 'c0 4-2 7-6 7H10c-2.5 0-3.5-1.5-8-8-1-1.7 1-3 2.5-1.5Z';
const IBEAM = 'M2 1.5c2 0 3 .5 3 2v11c0 1.5-1 2-3 2M8 1.5c-2 0-3 .5-3 2v11c0 1.5 1 2 3 2';
// x and y are the hotspot, the point of the picture that clicks.
const CURSORS = {
  arrow: { x: 1, y: 1, w: 16, h: 23, image: svg(16, 23,
    '<path d="M1 1V18.2L5 14.4L7.8 21L11.1 19.6L8.3 13.2H13.8Z" fill="#000" stroke="#fff" stroke-width="1.3"/>') },
  hand: { x: 7, y: 1, w: 20, h: 24, image: svg(20, 24,
    `<path d="${HAND}" fill="#fff" stroke="#000" stroke-width="1.2" stroke-linejoin="round"/>`) },
  text: { x: 5, y: 9, w: 10, h: 18, image: svg(10, 18,
    `<path d="${IBEAM}" fill="none" stroke="#fff" stroke-width="3"/><path d="${IBEAM}" fill="none" stroke="#000" stroke-width="1.2"/>`) },
};
const CURSOR_SCRIPT = `
  window.addEventListener('DOMContentLoaded', () => {
    const shapes = ${JSON.stringify(CURSORS)};
    const c = document.createElement('div');
    c.setAttribute('aria-hidden', 'true');
    c.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;left:-40px;top:-40px';
    document.documentElement.appendChild(c);
    const place = (x, y) => {
      const el = document.elementFromPoint(x, y);
      const wanted = el ? getComputedStyle(el).cursor : 'auto';
      const field = el?.matches('textarea, [contenteditable=""], [contenteditable=true], '
        + 'input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset], [type=range], [type=file], [type=color])');
      const s = shapes[wanted === 'pointer' ? 'hand' : wanted === 'text' || (wanted === 'auto' && field) ? 'text' : 'arrow'];
      Object.assign(c.style, { left: (x - s.x) + 'px', top: (y - s.y) + 'px', width: s.w + 'px', height: s.h + 'px',
        background: s.image + ' no-repeat' });
    };
    // Lets the recorder show the pointer on a freshly loaded page without sending the page any mouse event.
    window.__videoQaCursor = place;
    // A small ring that grows and fades where the button goes down.
    window.__videoQaPress = (x, y) => {
      const ring = document.createElement('div');
      ring.setAttribute('aria-hidden', 'true');
      ring.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;width:26px;height:26px;border-radius:50%;'
        + 'border:2px solid rgba(37,99,235,.9);background:rgba(37,99,235,.18);left:' + (x - 13) + 'px;top:' + (y - 13) + 'px';
      document.documentElement.appendChild(ring);
      ring.animate([{ transform: 'scale(.4)', opacity: 1 }, { transform: 'scale(1.3)', opacity: 0 }], { duration: 380, easing: 'ease-out' })
        .finished.then(() => ring.remove(), () => ring.remove());
    };
    for (const type of ['mousemove', 'mouseup']) document.addEventListener(type, (e) => place(e.clientX, e.clientY), true);
  });`;

let mouse = { x: 640, y: 360 };
// One eased bezier move from the pointer's current spot; each move starts where the last ended, never a jump.
async function bezier(page, x, y, duration, bendShare) {
  const from = mouse;
  const dx = x - from.x;
  const dy = y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance >= 1) {
    const bend = Math.min(40, distance * jitter(0.04, 0.12)) * bendShare * (Math.random() < 0.5 ? -1 : 1);
    const control = (along, share) => ({
      x: from.x + dx * along - (dy / distance) * bend * share,
      y: from.y + dy * along + (dx / distance) * bend * share,
    });
    const c1 = control(jitter(0.2, 0.4), 1);
    const c2 = control(jitter(0.65, 0.85), jitter(0.2, 0.6));
    const started = Date.now();
    for (let t = 0; t < 1;) {
      t = Math.min(1, (Date.now() - started) / duration);
      const e = t * t * t * (10 + t * (6 * t - 15));
      const at = (axis, to) => (1 - e) ** 3 * from[axis] + 3 * (1 - e) ** 2 * e * c1[axis] + 3 * (1 - e) * e ** 2 * c2[axis] + e ** 3 * to;
      await page.mouse.move(at('x', x), at('y', y));
      await page.waitForTimeout(16);
    }
  }
  mouse = { x, y };
}

// A hand on a mouse: about 250ms for a short move, up to about 700ms across the screen. A long move overshoots
// by a few px and corrects back.
async function glide(page, x, y) {
  const distance = Math.hypot(x - mouse.x, y - mouse.y);
  if (distance < 2) return;
  const duration = Math.min(700, 250 + 450 * Math.min(1, distance / 1000)) * jitter(0.9, 1.1);
  if (distance > 400) {
    const over = jitter(3, 8);
    await bezier(page, x + ((x - mouse.x) / distance) * over, y + ((y - mouse.y) / distance) * over, duration, 1);
    await bezier(page, x, y, jitter(110, 170), 0.3);
  } else {
    await bezier(page, x, y, duration, 1);
  }
}

// Holds the pointer for `ms`, letting it drift 1 to 3px now and then so it is never frozen.
async function holdStill(page, ms) {
  if (!HUMAN) return page.waitForTimeout(ms);
  const end = Date.now() + ms;
  let left = ms;
  while (left > 0) {
    const wait = Math.min(left, jitter(350, 700));
    await page.waitForTimeout(wait);
    if (Date.now() + 160 < end) {
      const angle = jitter(0, 2 * Math.PI);
      const size = jitter(1, 3);
      await bezier(page, mouse.x + Math.cos(angle) * size, mouse.y + Math.sin(angle) * size, jitter(110, 160), 0);
    }
    left = end - Date.now();
  }
}

// Several wheel steps that ease out, never one jump.
async function wheelScroll(page, dy) {
  const steps = Math.min(16, Math.max(6, Math.round(Math.abs(dy) / 60)));
  let sent = 0;
  for (let i = 1; i <= steps; i += 1) {
    const done = Math.round(dy * (1 - (1 - i / steps) ** 3));
    await page.mouse.wheel(0, done - sent);
    sent = done;
    await page.waitForTimeout(30 + 30 * i / steps);
  }
}

// acted.at records when the action itself took place, after the cursor glide and the typing, so a cut never removes them.
async function moveTo(page, selector, acted) {
  const target = page.locator(selector).first();
  if (HUMAN) {
    // Scroll to an off-screen target visibly instead of jumping there.
    const away = await target.evaluate((el) => {
      const { top, bottom, height } = el.getBoundingClientRect();
      return top < 0 || bottom > window.innerHeight ? top + height / 2 - window.innerHeight / 2 : 0;
    });
    if (away) {
      await wheelScroll(page, away);
      await pause(page, 150, 300);
    }
  }
  await target.scrollIntoViewIfNeeded();
  if (!HUMAN) return { target };
  const box = await target.boundingBox();
  let position;
  if (box) {
    const x = box.x + box.width * jitter(0.35, 0.65);
    const y = box.y + box.height * jitter(0.35, 0.65);
    await glide(page, x, y);
    // Settle on the target for 150 to 300ms before clicking.
    await pause(page, 150, 300);
    // Click where the pointer rests, so it does not jump to the middle; not when something else is at that point.
    const hit = await target.evaluate((el, at) => el.contains(document.elementFromPoint(at.x, at.y)), { x, y });
    if (hit) position = { x: x - box.x, y: y - box.y };
  }
  acted.at = Date.now();
  return { target, position };
}

// Click options: where the pointer rests, with the button held down as briefly as a finger holds it.
const clickAt = (position, extra) => ({ ...extra, ...(position && { position }), ...(HUMAN && { delay: jitter(50, 110) }) });

const pressFeedback = (page) => (HUMAN ? page.evaluate(({ x, y }) => window.__videoQaPress?.(x, y), mouse).catch(() => {}) : null);

async function humanType(page, selector, value, clear, acted) {
  const { target, position } = await moveTo(page, selector, acted);
  await pressFeedback(page);
  await target.click(clickAt(position));
  // fill starts empty; type appends, so put the caret after the existing text.
  if (clear) await target.fill('');
  else await target.press('End');
  // Long values type faster, so a pasted-length string does not drag the video.
  const speed = Math.min(1, 30 / value.length);
  if (!HUMAN) await page.keyboard.type(value);
  else {
    let previous = '';
    for (const ch of value) {
      await page.keyboard.type(ch);
      // Uneven keys, slower at the start of a word, now and then a short hesitation.
      const delay = jitter(40, 120) + (previous && ' @._-'.includes(previous) ? jitter(40, 130) : 0)
        + (Math.random() < 0.06 ? jitter(180, 400) : 0);
      await page.waitForTimeout(Math.max(12, speed * delay));
      previous = ch;
    }
  }
  acted.at = Date.now();
}

const ACTIONS = {
  // Waits for the load, then for network quiet up to TRAFFIC_WAIT_MS, so a page that keeps a request open (polling, a long poll) still opens.
  goto: async (page, s, base) => {
    await page.goto(new URL(s.url, base).href, { waitUntil: 'load' });
    await page.waitForLoadState('networkidle', { timeout: TRAFFIC_WAIT_MS }).catch(() => {});
  },
  // `button: "right"` opens a context menu; the cursor glides there first, so hover-driven menus see it.
  click: async (page, s, base, acted) => {
    const { target, position } = await moveTo(page, s.selector, acted);
    await pressFeedback(page);
    await target.click(clickAt(position, s.button && { button: s.button }));
  },
  fill: (page, s, base, acted) => humanType(page, s.selector, String(s.value ?? ''), true, acted),
  type: (page, s, base, acted) => humanType(page, s.selector, String(s.value ?? ''), false, acted),
  press: (page, s) => page.keyboard.press(s.key),
  select: async (page, s, base, acted) => (await moveTo(page, s.selector, acted)).target.selectOption(s.value),
  hover: (page, s, base, acted) => moveTo(page, s.selector, acted),
  check: async (page, s, base, acted) => {
    const { target, position } = await moveTo(page, s.selector, acted);
    await pressFeedback(page);
    await target.check(clickAt(position));
  },
  wait: (page, s) => page.waitForTimeout(s.ms ?? 1000),
  wait_for: (page, s) => page.locator(s.selector).first().waitFor(),
  scroll: (page, s, base, acted) => moveTo(page, s.selector, acted),
};

const EXPECTATIONS = {
  expect_visible: (page, s) => page.locator(s.selector).first()
    .waitFor({ state: 'visible', timeout: s.timeoutMs ?? EXPECT_TIMEOUT_MS }),
  expect_hidden: (page, s) => page.locator(s.selector).first()
    .waitFor({ state: 'hidden', timeout: s.timeoutMs ?? EXPECT_TIMEOUT_MS }),
  expect_text: async (page, s) => {
    const deadline = Date.now() + (s.timeoutMs ?? EXPECT_TIMEOUT_MS);
    while (Date.now() < deadline) {
      if ((await page.locator(s.selector || 'body').first().innerText()).includes(s.text)) return;
      await page.waitForTimeout(200);
    }
    throw new Error(`text not found: ${s.text}`);
  },
  expect_url: async (page, s) => {
    await page.waitForURL((url) => url.href.includes(s.contains), { timeout: s.timeoutMs ?? EXPECT_TIMEOUT_MS });
  },
  expect_count: async (page, s) => {
    const deadline = Date.now() + (s.timeoutMs ?? EXPECT_TIMEOUT_MS);
    let count;
    while (Date.now() < deadline) {
      count = await page.locator(s.selector).count();
      if (count === s.count) return;
      await page.waitForTimeout(200);
    }
    throw new Error(`expected ${s.count} matches, saw ${count}`);
  },
};

const ROLES = ['before', 'after'];

function roleOf(version) {
  if (version.role !== undefined) return String(version.role).toLowerCase();
  if (/before/i.test(version.label)) return 'before';
  return /after/i.test(version.label) ? 'after' : null;
}

const slugOf = (label) => String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-');

// Refuse a scenario that cannot give an honest verdict before spending time recording it.
function scenarioErrors() {
  const errors = [];
  const versions = Array.isArray(scenario.versions) ? scenario.versions : [];
  if (versions.length < 1 || versions.length > 2) errors.push('versions must list one or two versions');
  for (const version of versions) {
    if (!version.label || !version.baseUrl) errors.push('every version needs a label and a baseUrl');
    const role = roleOf(version);
    if (role !== null && !ROLES.includes(role)) errors.push(`unknown role "${version.role}" (use before or after)`);
  }
  if (versions.length === 2 && versions.map(roleOf).sort().join() !== 'after,before') {
    errors.push('two versions need one before and one after (label or role)');
  }
  if (new Set(versions.map((v) => slugOf(v.label))).size !== versions.length) errors.push('version labels must differ');
  const listed = PARTS ? PARTS.flatMap((part) => part.steps || []) : scenario.steps;
  const steps = Array.isArray(listed) ? listed : [];
  if (PARTS) {
    const names = PARTS.map((part) => part.name);
    if (versions.length !== 1) errors.push('parts need exactly one version');
    if (names.some((name) => !/^[a-z0-9-]+$/.test(name ?? '')) || new Set(names).size !== names.length) {
      errors.push('every part needs its own name (lower case letters, digits, dashes)');
    }
    if (PARTS.some((part) => !part.steps?.length)) errors.push('every part needs steps');
    if (CAPTIONS || FULL) errors.push('parts do not support captions or --full');
    if (redo.some((name) => !names.includes(name))) errors.push(`--part must name parts: ${names.join(', ')}`);
  } else if (redo.length) errors.push('--part needs a scenario with parts');
  [...steps, ...(PARTS || []).flatMap((part) => part.setup || [])].forEach((step, i) => {
    if (!ACTIONS[step.action] && !EXPECTATIONS[step.action]) errors.push(`unknown action "${step.action}" in step ${i + 1}`);
    if (step.button !== undefined && !['left', 'right', 'middle'].includes(step.button)) errors.push(`button must be left, right or middle in step ${i + 1}`);
  });
  for (const [i, step] of steps.entries()) {
    const text = plainCaption(step.caption ?? '');
    if (text.length > CAPTION_MAX_CHARS) console.error(`warning: caption of step ${i + 1} has ${text.length} characters (keep it under ${CAPTION_MAX_CHARS}, one line)`);
  }
  if (!steps.some((step) => EXPECTATIONS[step.action])) errors.push('steps need at least one expect_* check');
  for (const key of ['captions', 'trimWaits', 'full']) {
    if (scenario[key] !== undefined && typeof scenario[key] !== 'boolean') errors.push(`${key} must be true or false`);
  }
  if ([viewport.width, viewport.height].some((n) => !Number.isInteger(n) || n % 2)) {
    errors.push('viewport width and height must be even whole numbers (the video encoder needs even sizes)');
  }
  return errors;
}

const errors = scenarioErrors();
if (errors.length) {
  console.error(`invalid scenario:\n- ${errors.join('\n- ')}`);
  process.exit(2);
}
if (CAPTIONS && !/\sass\s/.test(execFileSync('ffmpeg', ['-hide_banner', '-filters']).toString())) {
  console.error('captions need ffmpeg with libass (the ass filter). On macOS: export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"');
  process.exit(2);
}
const font = execFileSync('fc-match', ['-f', '%{file}', 'sans:bold']).toString().trim();
mkdirSync(outDir, { recursive: true });

function srtTime(ms) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(Math.floor(ms % 1000), 3)}`;
}

// Resolves when the page a navigation request opens has loaded, or as soon as it is clear none will:
// the request failed, became a download, or finished without replacing the page (a 204, for one).
function pageLoaded(page, request) {
  return new Promise((resolve) => {
    let current = request;
    let committed = false;
    const listeners = {
      load: () => done(),
      download: () => done(),
      framenavigated: (frame) => { if (frame === page.mainFrame()) committed = true; },
      request: (next) => { if (next.redirectedFrom() === current) current = next; },
      requestfailed: (failed) => { if (failed === current) done(); },
      requestfinished: (finished) => {
        // A redirect finishes too; wait for the request it leads to.
        if (finished === current && !committed && !finished.redirectedTo()) done();
      },
    };
    const timer = setTimeout(() => done(), ACTION_TIMEOUT_MS);
    function done() {
      clearTimeout(timer);
      Object.entries(listeners).forEach(([event, fn]) => page.off(event, fn));
      resolve();
    }
    Object.entries(listeners).forEach(([event, fn]) => page.on(event, fn));
  });
}

// The middle of a wait is dead footage: mark it to be cut, keeping `edge` ms at each end.
function markIdle(cuts, from, to, edge) {
  if (TRIM && to - from > 2 * edge + 100) cuts.push({ start: from + edge, end: to - edge });
}

// A time on the recording's clock, moved earlier by every cut that comes before it.
const afterCuts = (cuts, t) => t - cuts.reduce((sum, c) => sum + Math.max(0, Math.min(t, c.end) - c.start), 0);

// The recording as small grey frames at the video's frame rate, up to the frame check's markers.
function sampleFrames(webm, end) {
  const raw = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', webm, '-vf',
    `${end ? `trim=end=${end.toFixed(3)},` : ''}fps=${FPS},scale=${SAMPLE.width}:${SAMPLE.height}:flags=area,format=gray`,
    '-f', 'rawvideo', '-'], { maxBuffer: 1024 ** 3 });
  const size = SAMPLE.width * SAMPLE.height;
  return Array.from({ length: Math.floor(raw.length / size) }, (_, i) => raw.subarray(i * size, (i + 1) * size));
}

function isBlank(pixels) {
  const counts = new Array(256).fill(0);
  for (const value of pixels) counts[value] += 1;
  const main = counts.indexOf(Math.max(...counts));
  const alike = counts.slice(Math.max(0, main - 4), main + 5).reduce((sum, n) => sum + n, 0);
  return pixels.length - alike < pixels.length * BLANK_SHARE;
}

const sameScreen = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 6);

const frameMs = (i) => (i * 1000) / FPS;

// Blank footage while a page opens: at the very start, or around a page load. A blank screen is kept when
// nothing is painted after it, when a step failed during it, or when a check found its content on it.
function blankCuts(frames, { loads, failed, seen }) {
  const cuts = [];
  const blank = frames.map(isBlank);
  for (let i = 0; i < frames.length; i += 1) {
    if (!blank[i]) continue;
    let j = i;
    while (blank[j]) j += 1;
    const [start, end] = [frameMs(i), frameMs(j)];
    const loading = i === 0 || loads.some((t) => t >= start - 1000 && t <= end);
    const evidence = failed.some((f) => f.from < end && f.to > start) || seen.some((t) => t >= start && t <= end - 300);
    if (j < frames.length && loading && !evidence) cuts.push({ start: Math.max(0, start - 1), end: end - 1 });
    i = j;
  }
  return cuts;
}

// An unchanged screen held longer than a person would look at it: the extra frames are copies, so nothing is lost.
function stillCuts(frames) {
  const cuts = [];
  let i = 0;
  while (i < frames.length) {
    let j = i + 1;
    while (j < frames.length && sameScreen(frames[i], frames[j])) j += 1;
    const keep = jitter(...STILL_MS);
    if (frameMs(j - i) > keep) cuts.push({ start: frameMs(i) + keep, end: frameMs(j) - 1 });
    i = j;
  }
  return cuts;
}

// Overlapping cuts become one, so no millisecond is counted twice when caption times shift.
function mergeCuts(cuts) {
  const merged = [];
  for (const cut of [...cuts].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && cut.start <= last.end) last.end = Math.max(last.end, cut.end);
    else merged.push({ ...cut });
  }
  return merged;
}

function captionFor(step, index, total, outcome) {
  const prefix = `Step ${index + 1}/${total}: ${step.caption}`;
  if (!outcome) return prefix;
  return `${prefix}\n${outcome.ok ? 'PASS' : 'FAIL'}: ${outcome.note}`;
}

// part: { name, steps, setup, from, endAt }. from is where the previous part ended; endAt is where the next one starts.
async function recordVersion(browser, version, part) {
  const slug = part ? part.name : slugOf(version.label);
  const from = part?.from;
  const rawDir = join(outDir, 'raw', slug);
  mkdirSync(rawDir, { recursive: true });
  const context = await browser.newContext({
    viewport,
    recordVideo: { dir: rawDir, size: viewport },
    storageState: from?.storageState || version.storageState || scenario.storageState,
    ignoreHTTPSErrors: true,
  });
  if (HUMAN) await context.addInitScript(CURSOR_SCRIPT);
  const page = await context.newPage();
  mouse = from?.mouse || { x: viewport.width / 2, y: viewport.height / 2 };
  const t0 = Date.now();
  // A new page starts without the drawn pointer's position; put it back where the mouse is.
  if (HUMAN) page.on('domcontentloaded', () => page.evaluate(({ x, y }) => window.__videoQaCursor?.(x, y), mouse).catch(() => {}));
  // When pages were requested and shown, when steps failed and when a check found content: what blankCuts needs.
  const marks = { loads: [], failed: [], seen: [] };
  // A slow server answers long after the request, and the blank screen starts only then.
  page.on('framenavigated', (shown) => shown === page.mainFrame() && marks.loads.push(Date.now() - t0));
  const consoleErrors = [];
  page.on('console', (msg) => msg.type() === 'error' && consoleErrors.push(msg.text()));
  page.on('pageerror', (err) => consoleErrors.push(err.message));
  const now = () => Date.now() - t0;
  // What an action started: a page load (when its request went out, and when the page finished loading),
  // and fetch/XHR traffic such as a Turbo Drive or SPA visit (when it began, what is pending, when it last changed).
  let navigation = null;
  const quietTraffic = () => ({ first: null, pending: new Set(), last: 0 });
  let traffic = quietTraffic();
  page.on('request', (request) => {
    if (['fetch', 'xhr'].includes(request.resourceType())) {
      traffic.first ??= now();
      traffic.pending.add(request);
      traffic.last = now();
    }
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    marks.loads.push(now());
    if (navigation) return;
    navigation = { start: now(), loaded: pageLoaded(page, request) };
  });
  const finished = (request) => { if (traffic.pending.delete(request)) traffic.last = now(); };
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);

  // Waits for the activity an action started, including a request sent just after it returned
  // (an onchange auto-submit, a key press), then cuts that wait, keeping the glide and typing before it.
  async function settle(acted) {
    const returned = now();
    const deadline = returned + TRAFFIC_WAIT_MS;
    while (!navigation && now() < deadline) {
      const idle = traffic.first === null ? now() - returned >= SETTLE_MS
        : traffic.pending.size === 0 && now() - traffic.last >= SETTLE_MS;
      if (idle) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (navigation) await navigation.loaded;
    const started = Math.min(navigation?.start ?? Infinity, traffic.first ?? Infinity);
    if (started !== Infinity) markIdle(cuts, Math.max(started, acted), now(), LOAD_EDGE_MS);
  }

  const cues = [];
  let cuts = [];
  const results = [];
  const steps = part ? part.steps : scenario.steps;
  let aborted = false;
  // Without captions, checks that follow each other are read in one look instead of one pause each.
  let looking = false;
  // When the last action that can start loading returned; a slow passing check cuts everything since then.
  let loadingFrom = null;

  // A later part first gets back to where the previous one ended, off camera: everything up to here is cut.
  if (from || part?.setup) {
    try {
      if (from) await page.goto(from.url, { waitUntil: 'load', timeout: NAVIGATION_TIMEOUT_MS });
      for (const step of part.setup || []) {
        page.setDefaultTimeout(step.timeoutMs ?? NAVIGATION_TIMEOUT_MS);
        if (EXPECTATIONS[step.action]) await EXPECTATIONS[step.action](page, step);
        else await ACTIONS[step.action](page, step, version.baseUrl, {});
      }
      await page.waitForLoadState('networkidle', { timeout: TRAFFIC_WAIT_MS }).catch(() => {});
      if (from) {
        await page.evaluate(({ x, y }) => window.scrollTo(x, y), from.scroll);
        mouse = from.mouse;
        await page.mouse.move(mouse.x, mouse.y);
      }
      await page.waitForTimeout(600);
    } catch (err) {
      results.push({ step: 0, action: 'setup', kind: 'action', ok: false, note: `setup failed: ${err.message.split('\n')[0]}` });
      aborted = true;
    }
    cuts.push({ start: 0, end: now() - 200 });
    navigation = null;
    traffic = quietTraffic();
  }

  for (const [i, step] of steps.entries()) {
    const start = Date.now() - t0;
    // Caption appears first, then a beat to "read" it before acting, like a person would. A blank first page has nothing to read.
    if (page.url() !== 'about:blank' && !looking) await pause(page, ...READ_PAUSE_MS);
    const kind = EXPECTATIONS[step.action] ? 'check' : 'action';
    let outcome = null;
    const actionFrom = Date.now();
    if (aborted) {
      outcome = { ok: false, skipped: true, note: 'skipped, an earlier step could not run' };
    } else if (kind === 'check') {
      const from = now();
      try {
        await EXPECTATIONS[step.action](page, step);
        outcome = { ok: true, note: step.pass || 'as expected', waitedMs: now() - from };
      } catch (err) {
        // The wait is cut from the video, so the caption keeps the real time spent waiting.
        const waitedMs = now() - from;
        const note = `${step.fail || err.message.split('\n')[0]} (waited ${(waitedMs / 1000).toFixed(1)}s)`;
        outcome = { ok: false, note, waitedMs };
      }
      // expect_url can pass before anything is drawn, so only a check that looks at the screen ends the loading.
      const looks = step.action !== 'expect_url';
      if (outcome.ok && looks && outcome.waitedMs > LOADING_MS) markIdle(cuts, loadingFrom ?? from, now(), LOAD_EDGE_MS);
      else markIdle(cuts, from, now(), CHECK_EDGE_MS);
      if (looks || !outcome.ok) loadingFrom = null;
    } else {
      // A missing selector should fail in seconds, not record 30s of a frozen page.
      page.setDefaultTimeout(step.timeoutMs ?? (step.action === 'goto' ? NAVIGATION_TIMEOUT_MS : ACTION_TIMEOUT_MS));
      const from = now();
      navigation = null;
      traffic = quietTraffic();
      const acted = { at: Date.now() };
      try {
        await ACTIONS[step.action](page, step, version.baseUrl, acted);
        if (step.action === 'goto' || step.action === 'wait_for') {
          markIdle(cuts, from, now(), LOAD_EDGE_MS);
        } else if (step.action !== 'wait') {
          await settle(acted.at - t0);
        }
      } catch (err) {
        outcome = { ok: false, note: `could not ${step.action}: ${err.message.split('\n')[0]}` };
        aborted = true;
      }
      loadingFrom = aborted || ['wait', 'hover', 'scroll'].includes(step.action) ? null : now();
    }
    if (outcome && !outcome.ok) marks.failed.push({ from: start, to: now() });
    else if (['expect_visible', 'expect_text'].includes(step.action)) marks.seen.push(now());
    looking = Boolean(HUMAN && !CAPTIONS && kind === 'check' && outcome.ok && EXPECTATIONS[steps[i + 1]?.action]);
    const base = CAPTIONS ? captionHold(step.caption) : outcome ? HOLD_MS.check : HOLD_MS.action;
    // Time the action itself took (glide, scroll, typing) already shows motion, so it counts toward the hold.
    const spent = CAPTIONS && kind === 'action' ? Date.now() - actionFrom : 0;
    const hold = Math.max(250, base * (HUMAN ? jitter(0.85, 1) : 1) - spent);
    await holdStill(page, step.holdMs ?? (looking ? jitter(80, 160) : hold));
    cues.push({ start, end: now(), text: captionFor(step, i, steps.length, outcome) });
    results.push({ step: i + 1, caption: step.caption, action: step.action, kind, ...(outcome || { ok: true, note: 'done' }) });
  }

  let end;
  if (part) {
    // Rest where the next part, already recorded, starts, so the join shows no jump.
    if (part.endAt && !aborted) {
      await glide(page, part.endAt.x, part.endAt.y);
      await page.waitForTimeout(300);
      if (cues.length) cues.at(-1).end = now();
    }
    end = { url: page.url(), mouse, scroll: await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY })),
      storageState: await context.storageState() };
  }

  // The page alone; the caption strip is added to it with the video.
  // Edge markers along the bottom and right of the viewport prove the page fills the video frame
  // (frameCheck). They are hit-tested invisible first: a page that covers an edge (a modal backdrop, a
  // transformed root) skips the check instead of failing it. burnCaptions trims the clip before them.
  const covered = await page.evaluate(({ css, size }) => new Promise((resolve) => {
    const edges = [`left:0;bottom:0;width:100vw;height:${size}px`, `top:0;right:0;height:100vh;width:${size}px`].map((box) => {
      const el = document.createElement('div');
      el.style.cssText = `position:fixed;${box};background:${css};opacity:0;z-index:2147483647`;
      return document.documentElement.appendChild(el);
    });
    const [bottom, right] = edges;
    // clientWidth and clientHeight leave out scrollbars, so the probe never lands on one.
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    const reached = document.elementFromPoint(width / 2, height - 2) === bottom
      && document.elementFromPoint(width - 2, height / 2) === right;
    if (!reached) {
      edges.forEach((el) => el.remove());
      resolve(true);
      return;
    }
    edges.forEach((el) => { el.style.opacity = '1'; });
    setTimeout(() => { edges.forEach((el) => el.remove()); resolve(false); }, 300);
  }), EDGE_MARKER).catch((err) => err.message.split('\n')[0]);
  // Headless Chrome sends video frames only when the page repaints, so a static page can leave the
  // recording empty ("Page did not produce any video frames"). Toggle a 1px overlay to force a repaint.
  await page.evaluate(() => new Promise((resolve) => {
    const dot = document.createElement('div');
    dot.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;background:rgba(0,0,0,0.01);pointer-events:none;z-index:2147483647';
    document.documentElement.appendChild(dot);
    requestAnimationFrame(() => requestAnimationFrame(() => { dot.remove(); requestAnimationFrame(resolve); }));
  })).catch(() => {});
  const pageShot = join(rawDir, `${slug}-final-page.png`);
  await page.screenshot({ path: pageShot, fullPage: false });
  const video = page.video();
  await context.close();
  const webm = join(rawDir, `${slug}.webm`);
  renameSync(await video.path(), webm);

  const checked = covered === true ? { ok: true, skipped: 'the page covers the viewport edges' }
    : covered ? { ok: false, note: `frame check could not run: ${covered}` } : frameCheck(webm);
  let blankMs = 0;
  if (TRIM) {
    const frames = sampleFrames(webm, checked.markerAt);
    const blank = blankCuts(frames, marks);
    blankMs = Math.round(blank.reduce((sum, c) => sum + c.end - c.start, 0));
    // Captions need their reading time, so only a video without them has still screens shortened.
    cuts = mergeCuts([...cuts, ...blank, ...(CAPTIONS ? [] : stillCuts(frames))]);
  }

  const shifted = cues.map((c) => ({ ...c, start: afterCuts(cuts, c.start), end: afterCuts(cuts, c.end) }));
  writeFileSync(join(outDir, `${slug}.srt`), shifted
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n'));

  const trimmedMs = Math.round(cuts.reduce((sum, c) => sum + c.end - c.start, 0));
  return { ...version, slug, webm, cues: shifted, cuts, trimmedMs, blankMs, results, aborted, consoleErrors, pageShot,
    frameCheck: checked, screenshot: join(outDir, `${slug}-final.png`), end, ...(part && { file: join('parts', `${slug}.mp4`) }) };
}

// Some browsers draw the page into only part of the video frame and fill the rest with grey (installed
// Chrome's headless mode on macOS did). Finds the first raw frame whose bottom and right edges both show
// the markers; markerAt is its time in the raw video, where the clip must end.
function frameCheck(webm) {
  const inset = EDGE_MARKER.size / 2;
  // Both edge strips side by side, so one frame's chroma minimum says whether every pixel is magenta.
  const strips = `scale=${viewport.width}:${viewport.height},split[a][b];[a]crop=iw:2:0:ih-${inset}[bottom];`
    + `[b]crop=2:ih:iw-${inset}:0,transpose=1[right];[bottom][right]hstack,signalstats,metadata=mode=print:file=-`;
  let log;
  try {
    log = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', webm, '-filter_complex', strips, '-f', 'null', '-'],
      { maxBuffer: 64 * 1024 * 1024 }).toString();
  } catch (err) {
    return { ok: false, note: `frame check could not read the recording: ${err.message.split('\n')[0]}` };
  }
  for (const entry of log.split(/(?=^frame:)/m)) {
    const value = (key) => Number(entry.match(new RegExp(`lavfi\\.signalstats\\.${key}=([\\d.]+)`))?.[1]);
    if (value('UMIN') > 180 && value('VMIN') > 180) {
      return { ok: true, markerAt: Number(entry.match(/pts_time:([\d.]+)/)[1]) };
    }
  }
  return { ok: false, note: 'page did not fill the video frame (the edge markers never reached its bottom and right)' };
}

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd: outDir, stdio: 'inherit' });
}

function textFile(name, text) {
  writeFileSync(join(outDir, name), text);
  return name;
}

// drawtext reads % as an expansion; expansion=none prints user text exactly as written.
const drawText = (file, options) => `drawtext=fontfile='${font}':textfile=${file}:expansion=none:fontcolor=white:${options}`;

// Drops the cut waits from the footage and closes the gaps, matching the shifted caption times.
function cutFilter(cuts) {
  if (!cuts.length) return '';
  const spans = cuts.map((c) => `between(t,${(c.start / 1000).toFixed(3)},${(c.end / 1000).toFixed(3)})`).join('+');
  return `,select='not(${spans})',setpts=N/FRAME_RATE/TB`;
}

// ASS time: H:MM:SS.cc
const assTime = (ms) => {
  const cs = Math.round(ms / 10);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${Math.floor(cs / 360000)}:${pad(Math.floor(cs / 6000) % 60)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
};

// The approved caption style, scaled from the 1280x800 script to the real video size: white Avenir Next Demi Bold
// in a translucent dark box at bottom centre. Text comes from the cues with step numbers and PASS/FAIL removed.
function assFile(cues, width, height) {
  const k = height / 800;
  const n = (v) => Math.round(v * k);
  const lines = cues.map((c) => ({ ...c, text: plainCaption(c.text) })).filter((c) => c.text)
    .map((c) => `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Cap,,0,0,0,,${c.text.replace(/[{}]/g, '')}`);
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Avenir Next Demi Bold,${n(42)},&H00FFFFFF,&H00FFFFFF,&H26000000,&H26000000,0,0,0,0,100,100,0.2,0,3,${n(10)},0,2,${n(70)},${n(70)},${n(28)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join('\n')}
`;
}

// Records are made without captions; with captions on, the clean clip is rendered a second time with the captions
// burned in at bottom centre over the video, and the clean original stays next to it.
function burnCaptions(rec) {
  const banner = textFile(`${rec.slug}-banner.txt`, `${rec.label}${rec.detail ? `  ·  ${rec.detail}` : ''}`);
  const colour = rec.role === 'before' ? '0xB42318' : '0x067647';
  const tail = ',format=yuv420p,setsar=1';
  const scale = `scale=${viewport.width}:${viewport.height}`;
  // The screencast sends no frames while the page is still, so repeat the last one and end the clip with the last caption.
  // The clip ends before the frame check's edge markers; the clock of the raw video can lead the cue times.
  const beforeMarkers = rec.frameCheck.markerAt ? `trim=end=${rec.frameCheck.markerAt.toFixed(3)},` : '';
  const page = `${beforeMarkers}${scale},fps=${FPS}${cutFilter(rec.cuts)},tpad=stop_mode=clone:stop_duration=1`;
  const length = ['-t', String(Math.ceil(((rec.cues.at(-1)?.end ?? 0) / 1000) * FPS) / FPS)];
  const bannerStrip = `pad=${viewport.width}:${viewport.height + BANNER_HEIGHT}:0:${BANNER_HEIGHT}:color=${colour},`
    + drawText(banner, 'fontsize=26:x=24:y=15');
  const out = `${rec.slug}.mp4`;
  if (FULL) {
    const ass = textFile(`${rec.slug}-full.ass`, assFile(rec.cues, frame.width, frame.height));
    ffmpeg(['-i', rec.webm, '-vf', `${page},${bannerStrip}${CAPTIONS ? `,ass=${ass}` : ''}${tail}`, '-an', '-c:v', 'libx264',
      '-preset', 'veryfast', '-crf', '22', ...length, out]);
  }
  // The footage with no captions, banner or cards: the clean original.
  ffmpeg(['-i', rec.webm, '-vf', `${page}${tail}`, '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', ...length,
    '-movflags', '+faststart', cleanName(rec)]);
  let shown = cleanName(rec);
  if (CAPTIONS) {
    const ass = textFile(`${rec.slug}.ass`, assFile(rec.cues, viewport.width, viewport.height));
    ffmpeg(['-i', cleanName(rec), '-vf', `crop=${viewport.width}:${viewport.height}:0:0,ass=${ass}`, '-c:v', 'libx264', '-crf', '18',
      '-preset', 'slow', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', captionedName(rec)]);
    shown = captionedName(rec);
  }
  // The last frame keeps the banner.
  ffmpeg(['-loop', '1', '-i', rec.pageShot, '-vf', `${scale},${bannerStrip}`, '-frames:v', '1', rec.screenshot]);
  contactSheet(shown, `${rec.slug}-sheet.png`);
  rec.freezes = freezes(shown, `${rec.slug}-freezedetect.txt`);
  return FULL ? out : null;
}

// freezedetect on a finished clip; every freeze it reports is listed, and one over FREEZE_FAIL_SECONDS fails the run (shorter ones are caption reading holds).
function freezes(clip, logName) {
  const run = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', join(outDir, clip), '-vf',
    `freezedetect=n=0.003:d=${FREEZE_SECONDS}`, '-map', '0:v', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const log = `${run.stderr}`.split('\n').filter((line) => /freeze_/.test(line)).join('\n');
  writeFileSync(join(outDir, logName), `${log}\n`);
  const found = [...log.matchAll(/freeze_duration: ([\d.]+)/g)].map((m) => Number(m[1]));
  // ffmpeg prints a duration only when the freeze ends; one that lasts to the end of the clip has just a start.
  const starts = [...log.matchAll(/freeze_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  if (starts.length > found.length) found.push(Math.round((secondsOf(clip) - starts.at(-1)) * 100) / 100);
  return found;
}

// <id>-before.mp4 and <id>-after.mp4; a version without a role keeps its slug.
const cleanName = (rec) => rec.file || `${scenario.id || 'video-qa'}-${rec.role || rec.slug}.mp4`;
const captionedName = (rec) => cleanName(rec).replace(/\.mp4$/, '-captions.mp4');

const secondsOf = (clip) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
  '-of', 'csv=p=0', join(outDir, clip)]).toString().trim());

// Twelve frames spread evenly over the whole clip, so a reviewer sees the trigger and the result.
function contactSheet(clip, sheet) {
  const seconds = secondsOf(clip);
  ffmpeg(['-i', clip, '-vf', `fps=${(12 / seconds).toFixed(4)},scale=640:-1,tile=4x3`, '-frames:v', '1', sheet]);
}

function card(name, lines) {
  const file = textFile(`${name}.txt`, lines.join('\n'));
  const out = `${name}.mp4`;
  ffmpeg([
    '-f', 'lavfi', '-i', `color=c=0x14233B:s=${frame.width}x${frame.height}:d=${CARD_SECONDS}:r=${FPS}`,
    '-vf', `${drawText(file, 'fontsize=34:line_spacing=18:x=(w-text_w)/2:y=(h-text_h)/2')},format=yuv420p,setsar=1`,
    '-c:v', 'libx264', '-preset', 'veryfast', out,
  ]);
  return out;
}

// A fix is proven only when a check fails on BEFORE and every step passes on AFTER. An action
// that could not run (server down, selector missing) or a page that did not fill the video proves
// nothing, so the run is INCOMPLETE.
// VIDEO_QA_FREEZE_GATE=off only lists freezes (tests with tiny pages whose only motion is the pointer).
const frozen = (rec) => process.env.VIDEO_QA_FREEZE_GATE !== 'off' && rec.freezes?.some((f) => f > FREEZE_FAIL_SECONDS);

function verdict(recs) {
  if (recs.some((r) => r.aborted || !r.frameCheck.ok || frozen(r))) return 'INCOMPLETE';
  const checkFailed = (rec) => rec.results.some((r) => r.kind === 'check' && !r.ok);
  if (recs.length === 1) return checkFailed(recs[0]) ? 'FAILING' : 'WORKING';
  if (checkFailed(recs.find((r) => r.role === 'after'))) return 'STILL BROKEN';
  return checkFailed(recs.find((r) => r.role === 'before')) ? 'FIXED' : 'NOT REPRODUCED ON BEFORE';
}

function summaryLine(rec) {
  const stopped = rec.results.find((r) => r.kind === 'action' && !r.ok && !r.skipped);
  if (stopped) return `${rec.label}: stopped at step ${stopped.step}, could not ${stopped.action}`;
  if (!rec.frameCheck.ok) return `${rec.label}: ${rec.frameCheck.note}`;
  if (frozen(rec)) return `${rec.label}: the video freezes for ${Math.max(...rec.freezes).toFixed(1)}s, fix the scenario and record again`;
  const checks = rec.results.filter((r) => r.kind === 'check');
  const failed = checks.filter((r) => !r.ok);
  if (failed.length === 0) return `${rec.label}: all ${checks.length} checks passed`;
  return `${rec.label}: ${failed.length} of ${checks.length} checks failed (${failed.map((r) => `step ${r.step}`).join(', ')})`;
}

// Frozen stretches of a finished clip, in ms, past the part a viewer should see.
function trimFrozen(clip, logName) {
  if (!TRIM) return 0;
  freezes(clip, logName);
  const log = readFileSync(join(outDir, logName), 'utf8');
  const ends = [...log.matchAll(/freeze_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const cuts = [...log.matchAll(/freeze_start: ([\d.]+)/g)]
    .map((m, i) => ({ start: Number(m[1]) * 1000 + FROZEN_KEEP_MS, end: (ends[i] ?? secondsOf(clip)) * 1000 - 40 }))
    .filter((c) => c.end > c.start);
  if (!cuts.length) return 0;
  const out = clip.replace(/\.mp4$/, '-trimmed.mp4');
  ffmpeg(['-i', clip, '-vf', `null${cutFilter(cuts)}`, '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]);
  renameSync(join(outDir, out), join(outDir, clip));
  return Math.round(cuts.reduce((sum, c) => sum + c.end - c.start, 0));
}

const blankFrames = (clip) => sampleFrames(join(outDir, clip)).filter(isBlank).length;

// The last frame of each part beside the first frame of the next: what differs there is a visible jump.
function checkJoins(names) {
  const joins = [];
  const pairs = [];
  for (let i = 1; i < names.length; i += 1) {
    const last = sampleFrames(join(outDir, 'parts', `${names[i - 1]}.mp4`)).at(-1);
    const first = sampleFrames(join(outDir, 'parts', `${names[i]}.mp4`))[0];
    const share = last.filter((value, at) => Math.abs(value - first[at]) > 24).length / last.length;
    joins.push({ between: [names[i - 1], names[i]], differs: Math.round(share * 1000) / 1000, ok: share <= JOIN_DIFF_SHARE });
    for (const [name, at] of [[names[i - 1], ['-sseof', '-0.1']], [names[i], []]]) {
      const png = join('parts', `join-${pairs.length}.png`);
      ffmpeg([...at, '-i', join('parts', `${name}.mp4`), '-frames:v', '1', '-update', '1', png]);
      pairs.push(png);
    }
  }
  if (pairs.length) {
    ffmpeg(['-framerate', '1', '-i', join('parts', 'join-%d.png'), '-vf', `scale=640:-1,tile=2x${joins.length}`, '-frames:v', '1', 'joins.png']);
  }
  return joins;
}

// Records each part that has no passing take yet (or is named by --part), then joins them all.
async function recordParts(browser) {
  const version = scenario.versions[0];
  mkdirSync(join(outDir, 'parts'), { recursive: true });
  const stateFile = (name) => join(outDir, 'parts', `${name}.json`);
  const saved = (name) => (existsSync(stateFile(name)) ? JSON.parse(readFileSync(stateFile(name), 'utf8')) : null);
  const wanted = (name) => redo.includes(name) || !saved(name)?.ok;
  const takes = [];
  for (const [i, part] of PARTS.entries()) {
    if (!wanted(part.name)) {
      takes.push(saved(part.name));
      continue;
    }
    const before = takes[i - 1];
    if (i && !before?.end) break;
    // Only a repeat take resets: on the first one the earlier parts have just built the state.
    if (part.reset && saved(part.name)) execSync(part.reset, { cwd: dirname(resolve(scenarioPath)), stdio: ['ignore', 2, 2] });
    const next = PARTS[i + 1]?.name;
    const rec = await recordVersion(browser, version,
      { ...part, from: before?.end, endAt: next && !wanted(next) ? saved(next).from?.mouse : null });
    burnCaptions(rec);
    const trimmedFrozenMs = trimFrozen(rec.file, `${rec.slug}-freezedetect.txt`);
    rec.freezes = freezes(rec.file, `${rec.slug}-freezedetect.txt`);
    contactSheet(rec.file, `${rec.slug}-sheet.png`);
    const blank = TRIM ? blankFrames(rec.file) : 0;
    const problems = [
      rec.aborted && 'a step could not run',
      rec.results.some((r) => r.kind === 'check' && !r.ok) && 'a check failed',
      !rec.frameCheck.ok && rec.frameCheck.note,
      frozen(rec) && 'frozen',
      blank > BLANK_FRAMES && `${blank} blank frames`,
    ].filter(Boolean);
    const take = { name: part.name, ok: !problems.length, problems, seconds: secondsOf(rec.file), trimmedFrozenMs,
      results: rec.results, consoleErrors: rec.consoleErrors, from: before?.end && { mouse: before.end.mouse }, end: rec.aborted ? null : rec.end };
    writeFileSync(stateFile(part.name), JSON.stringify(take));
    takes.push(take);
    if (rec.aborted) break;
  }

  const redoList = PARTS.map((part, i) => (takes[i]?.ok ? null : part.name)).filter(Boolean);
  const report = { title: scenario.title, verdict: 'INCOMPLETE', automated: true, video: null, redo: redoList, joins: [],
    parts: takes.map(({ name, ok, problems, seconds, trimmedFrozenMs, results, consoleErrors }) =>
      ({ name, ok, problems, seconds, trimmedFrozenMs, results, consoleErrors })) };
  if (!redoList.length) {
    const names = PARTS.map((part) => part.name);
    const video = `${scenario.id || 'video-qa'}-${roleOf(version) || 'after'}.mp4`;
    ffmpeg([...names.flatMap((name) => ['-i', join('parts', `${name}.mp4`)]), '-filter_complex', `concat=n=${names.length}:v=1[v]`,
      '-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', video]);
    report.joins = checkJoins(names);
    report.trimmedFrozenMs = trimFrozen(video, 'joined-freezedetect.txt');
    report.freezes = freezes(video, 'joined-freezedetect.txt');
    report.blankFrames = TRIM ? blankFrames(video) : 0;
    contactSheet(video, 'joined-sheet.png');
    report.video = join(outDir, video);
    report.seconds = secondsOf(video);
    const bad = report.joins.some((j) => !j.ok) || frozen(report) || report.blankFrames > BLANK_FRAMES;
    report.verdict = bad ? 'INCOMPLETE' : 'WORKING';
  }
  return report;
}

const browser = await chromium.launch({
  // Playwright's Chromium by default; VIDEO_QA_CHANNEL=chrome uses installed Chrome, whose headless
  // mode on macOS drew the page into only part of the video frame.
  channel: process.env.VIDEO_QA_CHANNEL || 'chromium',
  headless: process.env.VIDEO_QA_HEADED !== '1',
  // Human pacing sets its own timing; a per-call delay on top made every glide and keystroke crawl.
  slowMo: scenario.slowMo ?? (scenario.pace === 'fast' ? 200 : 0),
});
if (PARTS) {
  const report = await recordParts(browser).finally(() => browser.close());
  writeFileSync(join(outDir, 'results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, parts: report.parts.map(({ results, consoleErrors, ...part }) => part) }, null, 2));
  process.exit(report.verdict === 'WORKING' ? 0 : 2);
}
const recordings = [];
try {
  for (const version of scenario.versions) {
    recordings.push({ ...(await recordVersion(browser, version)), role: roleOf(version) });
  }
} finally {
  await browser.close();
}

const finalName = `${scenario.id || 'video-qa'}.mp4`;
const clips = recordings.map(burnCaptions);
const outcome = verdict(recordings);
if (FULL) {
  const segments = [card('title', [scenario.title, '', ...(scenario.subtitle ? [scenario.subtitle] : []),
    ...recordings.map((r) => `${r.label}: ${r.detail || r.baseUrl}`)])];
  recordings.forEach((rec, i) => segments.push(card(`${rec.slug}-card`, [rec.label, rec.detail || rec.baseUrl]), clips[i]));
  segments.push(card('summary', [`Verdict: ${outcome}`, '', ...recordings.map(summaryLine)]));
  const list = textFile('segments.txt', segments.map((s) => `file '${s}'`).join('\n'));
  ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', finalName]);

  if (recordings.length === 2 && scenario.sideBySide !== false) {
    ffmpeg(['-i', clips[0], '-i', clips[1], '-filter_complex',
      '[0:v][1:v]hstack=inputs=2:shortest=0,scale=1920:-2,format=yuv420p[v]', '-map', '[v]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', 'side-by-side.mp4']);
  }
}

const report = {
  title: scenario.title,
  verdict: outcome,
  automated: true,
  captions: CAPTIONS,
  video: FULL ? join(outDir, finalName) : null,
  sideBySide: FULL && existsSync(join(outDir, 'side-by-side.mp4')) ? join(outDir, 'side-by-side.mp4') : null,
  versions: recordings.map(({ label, detail, baseUrl, role, slug, results, aborted, frameCheck, consoleErrors, screenshot, trimmedMs, blankMs, freezes }) => ({
    label, detail, baseUrl, role, seconds: secondsOf(cleanName({ role, slug })), trimmedMs, blankMs, clip: FULL ? join(outDir, `${slug}.mp4`) : null,
    cleanClip: join(outDir, cleanName({ role, slug })),
    captionedClip: CAPTIONS ? join(outDir, captionedName({ role, slug })) : null, freezes, freezeLog: join(outDir, `${slug}-freezedetect.txt`), captions: join(outDir, `${slug}.srt`),
    sheet: join(outDir, `${slug}-sheet.png`), screenshot, aborted, frameCheck, results, consoleErrors,
  })),
};
writeFileSync(join(outDir, 'results.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ verdict: outcome, video: report.video, sideBySide: report.sideBySide,
  cleanClips: report.versions.map((v) => v.cleanClip),
  captionedClips: report.versions.map((v) => v.captionedClip),
  freezes: report.versions.map((v) => v.freezes),
  sheets: report.versions.map((v) => v.sheet),
  seconds: report.versions.map((v) => v.seconds),
  summary: recordings.map(summaryLine) }, null, 2));
const EXIT_CODES = { FIXED: 0, WORKING: 0, INCOMPLETE: 2 };
process.exitCode = EXIT_CODES[outcome] ?? 1;
