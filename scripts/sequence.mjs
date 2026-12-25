// 序列探针：打开页面一次，按真实时间在多个时刻各截一张图，并在每次截图前采集状态快照。
// 用来检查片头构建的各个阶段、爆发的时间线等「同一页面内随时间演变」的画面。
//
//   node scripts/sequence.mjs <url> --out-dir <dir> --prefix intro --times 2500,5000,8000
//                         [--width 1600] [--height 900] [--at "5000=js 表达式"]...
//
// --at "毫秒=表达式"：到达该时刻（截图前）先在页面里执行表达式，结果以 JSON 打印。
// 时刻以页面导航完成的那一刻为 0 点，按绝对时间调度（截图耗时不影响后续时刻）。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const valueFlags = new Set(['--out-dir', '--prefix', '--times', '--width', '--height', '--gpu', '--at']);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && valueFlags.has(args[i - 1])));
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const all = (name) =>
  args.flatMap((a, i) => (a === name && args[i + 1] !== undefined ? [args[i + 1]] : []));

const url = positional[0];
const outDir = flag('--out-dir', '');
const prefix = flag('--prefix', 'shot');
const times = flag('--times', '4000')
  .split(',')
  .map((t) => Number(t.trim()))
  .filter((t) => Number.isFinite(t))
  .sort((a, b) => a - b);
const width = Number(flag('--width', '1600'));
const height = Number(flag('--height', '900'));
const gpu = flag('--gpu', '');
const scripted = all('--at').map((entry) => {
  const at = Number(entry.slice(0, entry.indexOf('=')));
  const js = entry.slice(entry.indexOf('=') + 1);
  return { at, js };
});

if (!url || !outDir || times.length === 0) {
  console.error('usage: node scripts/sequence.mjs <url> --out-dir <dir> --times 2500,5000,8000');
  process.exit(1);
}

const candidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);
const browser = candidates.find((p) => existsSync(p));
if (!browser) {
  console.error('Chrome / Edge not found');
  process.exit(1);
}

const port = 9400 + Math.floor(Math.random() * 900);
const profile = mkdtempSync(join(tmpdir(), 'zc-seq-'));
const chromeArgs = [
  '--headless=new',
  `--remote-debugging-port=${port}`,
  `--window-size=${width},${height}`,
  '--force-device-scale-factor=1',
  '--hide-scrollbars',
  '--mute-audio',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--autoplay-policy=no-user-gesture-required',
  `--user-data-dir=${profile}`,
  'about:blank',
];
if (gpu === 'swiftshader') chromeArgs.push('--use-angle=swiftshader', '--enable-unsafe-swiftshader');
const chrome = spawn(browser, chromeArgs, { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = () => {
  try {
    chrome.kill();
  } catch {
    /* ignore */
  }
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};

let wsUrl = '';
for (let i = 0; i < 60 && !wsUrl; i++) {
  await sleep(250);
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl ?? '';
  } catch {
    /* retry */
  }
}
if (!wsUrl) {
  console.error('browser failed to start');
  cleanup();
  process.exit(1);
}

const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));

let nextId = 0;
const pending = new Map();
const logs = [];
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
    return;
  }
  if (message.method === 'Runtime.consoleAPICalled') {
    const text = message.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
    logs.push(`[console.${message.params.type}] ${text}`);
  } else if (message.method === 'Runtime.exceptionThrown') {
    const d = message.params.exceptionDetails;
    logs.push(`[exception] ${d.exception?.description ?? d.text}`);
  } else if (message.method === 'Log.entryAdded') {
    const e = message.params.entry;
    logs.push(`[log.${e.level}] ${e.text}`);
  }
};
const send = (method, params = {}) =>
  new Promise((resolvePromise) => {
    const id = ++nextId;
    pending.set(id, resolvePromise);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.result?.exceptionDetails) return { error: result.result.exceptionDetails.text };
  return result.result?.result?.value;
};

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

mkdirSync(resolve(outDir), { recursive: true });
await send('Page.navigate', { url });
const t0 = Date.now();

for (const time of times) {
  for (const step of scripted.filter((s) => s.at <= time)) {
    await sleep(Math.max(0, t0 + step.at - Date.now()));
    const value = await evaluate(step.js);
    console.log(`EVAL @${step.at}: ${JSON.stringify(value ?? null)}`);
    step.at = Infinity;
  }
  await sleep(Math.max(0, t0 + time - Date.now()));
  const state = await evaluate(
    '(() => { const a = window.__aurora; if (!a || !a.snapshot) return null; const s = a.snapshot(); return { fps: s.fps, tier: s.tier, mode: s.qualityMode, intro: s.intro, build: +s.build.toFixed(2), burst: +s.burstTime.toFixed(2), morph: +s.morph.toFixed(2), hands: s.handCount, camera: s.camera, tracker: s.tracker, delegate: s.delegate, photos: s.photos, w: innerWidth, h: innerHeight }; })()',
  );
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const target = resolve(join(outDir, `${prefix}_${String(time).padStart(6, '0')}.png`));
  writeFileSync(target, Buffer.from(shot.result.data, 'base64'));
  console.log(`SHOT ${target} (+${Date.now() - t0}ms) ${JSON.stringify(state ?? null)}`);
}

if (logs.length) console.log(logs.slice(0, 60).join('\n'));
else console.log('(console clean)');

ws.close();
cleanup();
process.exit(0);
