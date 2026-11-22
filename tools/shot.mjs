// shot.mjs — deterministic screenshots for the design loop.
//
// Drives the Edge/Chrome already installed via the DevTools protocol. No npm
// dependencies: Node 22+ ships global fetch and WebSocket.
//
// Why not the browser's own --screenshot flag: it relies on --virtual-time-budget,
// which never exhausts on a page with looping animation (falling snow, drifting
// steam), so the browser hangs and writes nothing. This waits for the real load
// event instead, then settles for a fixed period.
//
//   node tools/shot.mjs --url http://localhost:5173 --out shots/hero.png
//   node tools/shot.mjs --url http://localhost:5173 --out shots/full.png --full
//   node tools/shot.mjs --url http://localhost:5173 --out shots/m.png --width 390 --height 844

import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const flag = (name) => argv.includes(`--${name}`);

const url = arg('url');
const out = arg('out');
const width = Number(arg('width', 1280));
const height = Number(arg('height', 900));
const settle = Number(arg('settle', 2500)); // let entrance animations resolve
const scrollTo = Number(arg('scroll', 0));  // wheel down this many px before capturing
const full = flag('full');

if (!url || !out) {
  console.error('usage: node tools/shot.mjs --url <url> --out <file.png> [--full] [--scroll PX] [--width N] [--height N] [--settle MS]');
  process.exit(2);
}

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const browser = BROWSERS.find(existsSync);
if (!browser) {
  console.error('No Edge or Chrome found.');
  process.exit(1);
}

const port = 9200 + Math.floor(Math.random() * 700);
const profileTag = `shot-${Math.random().toString(36).slice(2, 10)}`;
const profile = join(tmpdir(), profileTag);

const proc = spawn(browser, [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--no-first-run',
  '--no-default-browser-check',
  '--force-color-profile=srgb',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  `--window-size=${width},${height}`,
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

let browserWsUrl = null;

// The stub launcher has already exited by now, so proc.kill() hits nothing. Kill
// whatever still holds our throwaway profile. The match is on the unique profile
// tag alone, so the user's own browser windows are never touched.
function killStrays() {
  spawnSync('powershell', ['-NoProfile', '-Command', [
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' or Name='chrome.exe'"`,
    `Where-Object { $_.CommandLine -like '*${profileTag}*' }`,
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
  ].join(' | ')], { stdio: 'ignore' });
}

async function cleanup() {
  try {
    if (browserWsUrl) {
      const b = new WebSocket(browserWsUrl);
      await new Promise((res, rej) => {
        b.addEventListener('open', res, { once: true });
        b.addEventListener('error', rej, { once: true });
        setTimeout(rej, 3000);
      });
      b.send(JSON.stringify({ id: 999999, method: 'Browser.close' }));
      await new Promise((r) => setTimeout(r, 400));
      b.close();
    }
  } catch { /* fall through to the hard kill */ }
  try { proc.kill(); } catch { /* stub already gone */ }
  killStrays();
  // Killing the browser does not remove its profile. A system critic found the
  // temp drive at 0 bytes free with 108 of these left behind, about 17GB.
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}

// Cleanup must also run when this process is killed or times out, which is how
// the strays accumulated in the first place.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { killStrays(); try { rmSync(profile, { recursive: true, force: true }); } catch {} process.exit(1); });
}

// The Windows browser binary is a launcher stub: it relaunches the real versioned
// browser and exits 0 immediately, so the spawned process never reports the debug
// port itself. Poll the endpoint until the real browser answers.
const deadline = Date.now() + 30000;
let ready = false;
while (Date.now() < deadline) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (r.ok) {
      browserWsUrl = (await r.json()).webSocketDebuggerUrl;
      ready = true;
      break;
    }
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 250));
}
if (!ready) {
  console.error(`browser never opened a debug port on ${port}`);
  killStrays();
  process.exit(1);
}

let exitCode = 0;
try {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res) => ws.addEventListener('open', res, { once: true }));

  let msgId = 0;
  const pending = new Map();
  const events = new Map();

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    } else if (msg.method && events.has(msg.method)) {
      events.get(msg.method)();
      events.delete(msg.method);
    }
  });

  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++msgId;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const once = (method) => new Promise((res) => events.set(method, res));

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: width < 768,
  });

  const loaded = once('Page.loadEventFired');
  await send('Page.navigate', { url });
  await Promise.race([loaded, new Promise((r) => setTimeout(r, 30000))]);
  await new Promise((r) => setTimeout(r, settle));

  // Sites that hijack scrolling (Lenis, GSAP ScrollTrigger, any smooth-scroll
  // library) ignore programmatic scrollTo, so their reveals never fire. Synthesised
  // wheel events go through the same path a real user does and do trigger them.
  if (scrollTo > 0) {
    let travelled = 0;
    while (travelled < scrollTo) {
      const delta = Math.min(400, scrollTo - travelled);
      await send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: Math.floor(width / 2), y: Math.floor(height / 2),
        deltaX: 0, deltaY: delta,
      });
      travelled += delta;
      await new Promise((r) => setTimeout(r, 120));
    }
    await new Promise((r) => setTimeout(r, settle));
  }

  // A tall-viewport capture never scrolls, so anything gated on a scroll-triggered
  // reveal stays invisible and the shot silently omits half the design. Walk the
  // page first to let those fire, then return to the top before capturing.
  if (full) {
    await send('Runtime.enable');
    await send('Runtime.evaluate', {
      expression: `(async () => {
        const step = Math.max(200, window.innerHeight * 0.8);
        for (let y = 0; y < document.body.scrollHeight; y += step) {
          window.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 250));
        }
        window.scrollTo(0, 0);
        await new Promise((r) => setTimeout(r, 400));
      })()`,
      awaitPromise: true,
    });
    await new Promise((r) => setTimeout(r, 800));
  }

  const { data } = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: full,
  });

  const outPath = resolve(process.cwd(), out);
  mkdirSync(dirname(outPath), { recursive: true });
  const buf = Buffer.from(data, 'base64');
  writeFileSync(outPath, buf);
  console.log(`OK  ${outPath}  ${width}x${full ? 'full' : height}  ${buf.length} bytes`);

  ws.close();
} catch (err) {
  console.error(`capture failed: ${err.message}`);
  exitCode = 1;
}

await cleanup();
process.exit(exitCode);
