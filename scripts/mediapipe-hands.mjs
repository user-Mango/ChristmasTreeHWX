// 研究工具：直接查询 MediaPipe 手部关键点模型的原始左右手标签（不经过本项目的手势管线）。
//
//   node scripts/mediapipe-hands.mjs <页面基址> <照片...>
//   例：node scripts/mediapipe-hands.mjs http://127.0.0.1:5190 tests/fixtures/real-hands/*.jpg
//
// 对每张照片分别以「原图」与「水平镜像」各推理一次（IMAGE 模式，最多 2 只手），输出：
//   - 模型给出的左右手标签与分数
//   - 画面内的手性指标 cross2d（腕→食指根 × 腕→中指根 的二维叉积，正负号随手在画面里朝向翻转）
//   - 深度线索：食指尖、食指根相对手腕的 z（模型的世界坐标，单位约等于米）
// 用来核对「未镜像画面下标签对应哪只手」——官方文档与包内类型注释的说法相反，只能靠实测。
// 需要一个已经在跑的开发 / 预览服务器（页面基址）以及构建产物里的 vision_bundle 分块。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [base, ...files] = process.argv.slice(2);
if (!base || files.length === 0) {
  console.error('usage: node scripts/mediapipe-hands.mjs <base url> <image files...>');
  process.exit(1);
}
const distAssets = resolve('dist/assets');
const chunk = readdirSync(distAssets).find((name) => /^vision_bundle-.*\.js$/.test(name));
if (!chunk) {
  console.error('dist/assets 里没有 vision_bundle 分块：请先 npm run build');
  process.exit(1);
}

const browser = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => existsSync(p));
if (!browser) {
  console.error('Chrome / Edge not found');
  process.exit(1);
}

const port = 9400 + Math.floor(Math.random() * 900);
const profile = mkdtempSync(join(tmpdir(), 'zc-mphands-'));
const chrome = spawn(
  browser,
  ['--headless=new', `--remote-debugging-port=${port}`, '--window-size=800,600', '--mute-audio', '--no-first-run', '--use-gl=angle', `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: 'ignore' },
);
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
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
};
const send = (method, params = {}) =>
  new Promise((resolvePromise) => {
    const id = ++nextId;
    pending.set(id, resolvePromise);
    ws.send(JSON.stringify({ id, method, params }));
  });

await send('Runtime.enable');
await send('Page.enable');
// 同源的轻量页面：只为了拿到与 wasm / 模型相同的源
await send('Page.navigate', { url: `${base.replace(/\/$/, '')}/dev/ui.html?state=idle` });
await sleep(1500);

const images = Object.fromEntries(
  files.map((file) => [file.split(/[\\/]/).pop(), readFileSync(file).toString('base64')]),
);
const expression = `(async (images) => {
  const vision = await import(${JSON.stringify(`/dist/assets/${chunk}`)});
  const fileset = await vision.FilesetResolver.forVisionTasks('/mediapipe/wasm');
  const landmarker = await vision.HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: '/models/hand_landmarker.task', delegate: 'GPU' },
    runningMode: 'IMAGE',
    numHands: 2,
    minHandDetectionConfidence: 0.2,
    minHandPresenceConfidence: 0.2,
    minTrackingConfidence: 0.2,
  });
  const out = [];
  for (const name of Object.keys(images)) {
    const img = new Image();
    img.src = 'data:image/jpeg;base64,' + images[name];
    await img.decode();
    for (const mirror of [false, true]) {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (mirror) { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }
      ctx.drawImage(img, 0, 0);
      const result = landmarker.detect(canvas);
      const hands = result.handedness.map((cats, i) => {
        const lm = result.landmarks[i];
        const wm = result.worldLandmarks[i];
        const ix = wm[5].x - wm[0].x;
        const iy = wm[5].y - wm[0].y;
        const mx = wm[9].x - wm[0].x;
        const my = wm[9].y - wm[0].y;
        return {
          label: cats[0].categoryName,
          score: Number(cats[0].score.toFixed(2)),
          wristX: Number(lm[0].x.toFixed(2)),
          wristY: Number(lm[0].y.toFixed(2)),
          cross2d: Number((ix * my - iy * mx).toFixed(4)),
          indexTipZ: Number((wm[8].z - wm[0].z).toFixed(3)),
          indexMcpZ: Number((wm[5].z - wm[0].z).toFixed(3)),
        };
      });
      out.push({ name, mirror, hands });
    }
  }
  return out;
})(${JSON.stringify(images)})`;

const evaluated = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
const value = evaluated.result?.result?.value;
if (!value) {
  console.error(JSON.stringify(evaluated.result?.exceptionDetails ?? evaluated, null, 1).slice(0, 2000));
} else {
  for (const row of value) {
    console.log(`${row.name} ${row.mirror ? '[镜像]' : '[原图]'} -> ${row.hands.length} 只手`);
    for (const hand of row.hands) {
      console.log(`    ${hand.label} (${hand.score})  腕(${hand.wristX}, ${hand.wristY})  cross2d=${hand.cross2d}  食指尖z=${hand.indexTipZ} 食指根z=${hand.indexMcpZ}`);
    }
  }
}
ws.close();
cleanup();
process.exit(0);
