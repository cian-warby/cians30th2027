// measure.mjs — dump the computed reality of a rendered page.
//
// The system critic checks objective adherence to design-system.md. Some of those
// rules (how many type sizes exist, whether anything is rounded, which easing curves
// are in play) are not reliably readable off a screenshot, and reading the source
// would make the critic judge intent instead of result. This reports what the
// browser actually computed.
//
//   node tools/measure.mjs --url http://localhost:5173

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i === -1 ? d : argv[i + 1]; };
const url = arg('url', 'http://localhost:5173');
const settle = Number(arg('settle', 3000));
// A rule that holds at 1280 and breaks at 390 has not held. --width/--height
// let the same reading be taken at a true phone width without a second tool.
const width = Number(arg('width', 1280));
const height = Number(arg('height', 900));

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const browser = BROWSERS.find(existsSync);
if (!browser) { console.error('No Edge or Chrome found.'); process.exit(1); }

const port = 9900 + Math.floor(Math.random() * 90);
let profileDir = null;
const profileTag = `measure-${Math.random().toString(36).slice(2, 10)}`;
const proc = spawn(browser, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
  '--no-default-browser-check',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profileDir = join(tmpdir(), profileTag)}`,
  `--window-size=${width},${height}`, 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

function killStrays() {
  spawnSync('powershell', ['-NoProfile', '-Command', [
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' or Name='chrome.exe'"`,
    `Where-Object { $_.CommandLine -like '*${profileTag}*' }`,
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
  ].join(' | ')], { stdio: 'ignore' });
  // The browser dies but its profile does not. These filled the temp drive.
  try { if (profileDir) rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { killStrays(); process.exit(1); });
}

const deadline = Date.now() + 30000;
let ready = false;
while (Date.now() < deadline) {
  try { if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) { ready = true; break; } } catch {}
  await new Promise((r) => setTimeout(r, 250));
}
if (!ready) { console.error('browser never started'); killStrays(); process.exit(1); }

const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pending = new Map();
const events = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  else if (m.method && events.has(m.method)) { events.get(m.method)(); events.delete(m.method); }
});
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });

await send('Page.enable');
await send('Runtime.enable');
// --window-size does NOT give a true small viewport: asking for 390 yields 496
// in this headless build, so a "390" reading was silently a 496 reading and the
// content column measured 448px instead of 342px. Emulation is the only honest
// way down, and it is what shot.mjs has always used.
await send('Emulation.setDeviceMetricsOverride', {
  width, height, deviceScaleFactor: 1, mobile: width < 768,
});
const loaded = new Promise((r) => events.set('Page.loadEventFired', r));
await send('Page.navigate', { url });
await Promise.race([loaded, new Promise((r) => setTimeout(r, 20000))]);
await new Promise((r) => setTimeout(r, settle));

// Walk the page so lazy reveals have run before we measure.
await send('Runtime.evaluate', {
  expression: `(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += window.innerHeight * 0.8) {
      window.scrollTo(0, y); await new Promise(r => setTimeout(r, 120));
    }
    window.scrollTo(0, 0); await new Promise(r => setTimeout(r, 300));
  })()`, awaitPromise: true,
});

const { result } = await send('Runtime.evaluate', {
  returnByValue: true,
  expression: `(() => {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return (r.width > 0 || r.height > 0) && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const hasText = (el) => [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());

    const sizes = {}, families = {}, radii = {}, colors = {}, eases = {}, durs = {};
    const offSpec = [];

    document.querySelectorAll('body *').forEach((el) => {
      if (!vis(el)) return;
      const s = getComputedStyle(el);

      if (hasText(el)) {
        const px = s.fontSize;
        sizes[px] = (sizes[px] || 0) + 1;
        const fam = s.fontFamily.split(',')[0].replace(/["']/g, '');
        families[fam] = (families[fam] || 0) + 1;
      }

      const r = s.borderRadius;
      if (r && r !== '0px') {
        radii[r] = (radii[r] || 0) + 1;
        offSpec.push('rounded: ' + el.tagName.toLowerCase() + '.' + (el.className || '').toString().slice(0, 30) + ' = ' + r);
      }

      [s.color, s.backgroundColor, s.borderTopColor].forEach((c) => {
        if (c && c !== 'rgba(0, 0, 0, 0)') colors[c] = (colors[c] || 0) + 1;
      });

      if (s.transitionDuration !== '0s') {
        s.transitionDuration.split(', ').forEach(d => { durs[d] = (durs[d] || 0) + 1; });
        s.transitionTimingFunction.split(', ').forEach(e => { eases[e] = (eases[e] || 0) + 1; });
      }
      if (s.animationDuration !== '0s') {
        s.animationDuration.split(', ').forEach(d => { durs['anim ' + d] = (durs['anim ' + d] || 0) + 1; });
      }
    });

    const sortDesc = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]);
    return {
      pageHeight: document.body.scrollHeight,
      viewports: +(document.body.scrollHeight / 900).toFixed(1),
      typeSizes: sortDesc(sizes),
      typeSizeCount: Object.keys(sizes).length,
      families: sortDesc(families),
      colors: sortDesc(colors).slice(0, 16),
      radii: sortDesc(radii),
      transitionDurations: sortDesc(durs),
      easings: sortDesc(eases),
      offSpec: offSpec.slice(0, 20),
    };
  })()`,
});

console.log(JSON.stringify(result.value, null, 2));

ws.close();
try { proc.kill(); } catch {}
killStrays();
process.exit(0);
