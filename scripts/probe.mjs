// 页面探针：用 Chrome DevTools 协议打开页面，实时等待后截图，并输出控制台日志 / 异常 / 着色器编译错误。
// 与 shot.mjs 的区别：这里按真实时间运行（可以测真实帧率），并能拿到报错信息。
//
//   node scripts/probe.mjs <url> [--out shot.png] [--wait 4000] [--width 1600] [--height 900]
//                         [--eval "js 表达式"] [--eval-at 毫秒] [--gpu swiftshader]
//
// --eval 在等待结束前执行（默认在截图前 300ms），表达式可以返回 Promise，结果以 JSON 打印。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const valueFlags = new Set(['--out', '--wait', '--width', '--height', '--eval', '--eval-at', '--gpu']);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && valueFlags.has(args[i - 1])));
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const url = positional[0];
if (!url) {
  console.error('用法: node scripts/probe.mjs <url> [--out shot.png] [--wait 4000] [--eval "expr"]');
  process.exit(1);
}

const out = flag('--out', '');
const wait = Number(flag('--wait', '4000'));
const evalAt = Number(flag('--eval-at', String(Math.max(0, wait - 300))));
const expression = flag('--eval', '');
const width = Number(flag('--width', '1600'));
const height = Number(flag('--height', '900'));
const gpu = flag('--gpu', '');

const candidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);
const browser = candidates.find((p) => existsSync(p));
if (!browser) {
  console.error('未找到 Chrome / Edge');
  process.exit(1);
}

// 调试端口向系统要一个空闲的：随机挑端口偶尔会撞上已被占用的，那样 Chrome 起不来
const port = await new Promise((resolvePort, reject) => {
  const server = createServer();
  server.unref();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port: free } = server.address();
    server.close(() => resolvePort(free));
  });
});
const profile = mkdtempSync(join(tmpdir(), 'zc-probe-'));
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
for (let i = 0; i < 120 && !wsUrl; i++) {
  await sleep(250);
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl ?? '';
  } catch {
    /* retry */
  }
}
if (!wsUrl) {
  console.error('浏览器启动失败');
  cleanup();
  process.exit(1);
}

const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));

let nextId = 0;
const pending = new Map();
const logs = [];
const pushLog = (line) => {
  logs.push(line);
  if (logs.length <= 60) return;
  logs[59] = `…（共 ${logs.length} 条，已省略后续）`;
};
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
    return;
  }
  if (message.method === 'Runtime.consoleAPICalled') {
    const text = message.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
    pushLog(`[console.${message.params.type}] ${text}`);
  } else if (message.method === 'Runtime.exceptionThrown') {
    const d = message.params.exceptionDetails;
    pushLog(`[exception] ${d.exception?.description ?? d.text}`);
  } else if (message.method === 'Log.entryAdded') {
    const e = message.params.entry;
    pushLog(`[log.${e.level}] ${e.text}`);
  }
};
const send = (method, params = {}) =>
  new Promise((resolvePromise) => {
    const id = ++nextId;
    pending.set(id, resolvePromise);
    ws.send(JSON.stringify({ id, method, params }));
  });

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');

// 让 --window-size 与页面视口严格一致
const emulated = await send('Emulation.setDeviceMetricsOverride', {
  width,
  height,
  deviceScaleFactor: 1,
  mobile: false,
});
void emulated;

await send('Page.navigate', { url });
await sleep(evalAt);

if (expression) {
  const evaluated = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  const value = evaluated.result?.result?.value;
  console.log('EVAL:', JSON.stringify(value !== undefined ? value : evaluated.result, null, 1));
  await sleep(Math.max(0, wait - evalAt));
} else {
  await sleep(wait - evalAt);
}

if (out) {
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const target = resolve(out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, Buffer.from(shot.result.data, 'base64'));
  console.log('SCREENSHOT:', target);
}

if (logs.length) console.log(logs.join('\n'));
else console.log('(控制台无输出)');

ws.close();
cleanup();
process.exit(0);
