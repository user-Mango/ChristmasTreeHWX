// 把 MediaPipe 的 wasm 运行时与手部关键点模型同步到 public/，
// 让应用运行时不依赖任何 CDN（模型与 wasm 都随构建产物一起部署）。
import { cp, access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));

const srcWasm = join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
const dstWasm = join(root, 'public', 'mediapipe', 'wasm');
const dstModels = join(root, 'public', 'models');
const modelFile = join(dstModels, 'hand_landmarker.task');
const modelUrl =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const exists = (p) =>
  access(p)
    .then(() => true)
    .catch(() => false);

await mkdir(dstWasm, { recursive: true });
await mkdir(dstModels, { recursive: true });

// wasm 运行时（来自 npm 包）
if (args.has('--if-missing') && (await exists(join(dstWasm, 'vision_wasm_internal.js')))) {
  console.log('[assets] mediapipe wasm 已存在，跳过');
} else {
  await cp(srcWasm, dstWasm, { recursive: true });
  console.log('[assets] 已同步 mediapipe wasm -> public/mediapipe/wasm');
}

// 手部关键点模型：本地没有才下载（离线环境下若已存在则直接复用）。
// 作为 postinstall（--if-missing）运行时，下载失败不让 npm install 失败（离线也能装完依赖），只给出醒目提示；
// 手动执行 npm run assets 时失败会抛错。
const downloadModel = async () => {
  const res = await fetch(modelUrl);
  if (!res.ok) throw new Error(`模型下载失败: ${res.status} ${modelUrl}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.byteLength < 5 * 1024 * 1024) throw new Error(`模型文件不完整（${buffer.byteLength} 字节）: ${modelUrl}`);
  await writeFile(modelFile, buffer);
  console.log(`[assets] 已下载 hand_landmarker.task（${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB）`);
};

if (await exists(modelFile)) {
  console.log('[assets] hand_landmarker.task 已存在，跳过');
} else if (args.has('--if-missing')) {
  try {
    await downloadModel();
  } catch (error) {
    console.warn(`[assets] 警告：手部关键点模型没有下载成功（${error instanceof Error ? error.message : String(error)}）`);
    console.warn('[assets] 摄像头手势需要 public/models/hand_landmarker.task：联网后运行 `npm run assets`，或手动把文件放到该路径。');
  }
} else {
  await downloadModel();
}
