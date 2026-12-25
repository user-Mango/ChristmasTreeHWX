/**
 * 手势识别的后台线程：模型加载与推理全部在这里进行，主线程只负责取帧与消费结果。
 *
 * 为什么必须分线程：MediaPipe 的 detectForVideo 是同步阻塞的（GPU 后端也一样——命令提交、
 * 纹理上传、结果回读都在调用线程上完成）。真机实测单帧 21～30ms，而 30fps 的摄像头每 33ms
 * 就来一帧，主线程有一大半时间被推理占着，渲染自然掉帧。挪到 Worker 之后主线程的推理开销
 * 只剩一次 createImageBitmap（640×480 约 1～3ms）。
 *
 * GPU 后端在 Worker 里需要 OffscreenCanvas 提供 WebGL2 上下文；拿不到就自动回退 CPU
 * （HandTracker 内部已经实现回退与超时，这里直接复用，行为与主线程推理完全一致）。
 *
 * 代价是这里拿不到 `<video>`，每帧只能推一张 ImageBitmap 过去，比主线程那条「视频帧直接当纹理」
 * 的路径多一次转换：单次推理实测慢 5～6ms（24 对 18.6）。换来的是这 24ms 完全不在主线程上，
 * 掉帧归零。取舍数据见 README 的「主线程推理还是后台线程」。
 *
 * 这个文件必须以 **module worker** 的方式加载（`new Worker(url, { type: 'module' })`），
 * wasm 运行时的加载方式与主线程不同，原因见下方 loadWasmModule 的说明。
 */
/// <reference lib="webworker" />
import { HandTracker } from './HandTracker';
import type { WorkerRequest, WorkerResponse } from './workerProtocol';

/** Worker 全局。加载脚本会往上面挂 ModuleFactory / Module，所以按索引签名访问 */
type WorkerScope = DedicatedWorkerGlobalScope & Record<string, unknown>;

const scope = self as unknown as WorkerScope;

let tracker: HandTracker | null = null;
let warmedUp = false;
let initializing = false;

function post(message: WorkerResponse, transfer?: Transferable[]): void {
  scope.postMessage(message, transfer ?? []);
}

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;
  switch (message.type) {
    case 'init':
      void init(message);
      break;
    case 'frame':
      runFrame(message);
      break;
    case 'close':
      tracker?.close();
      tracker = null;
      scope.close();
      break;
    default:
      break;
  }
};

/**
 * 加载 wasm 运行时，并把 ModuleFactory 挂到 self 上。
 *
 * 这里必须是 **module worker**：Vite 在开发与生产模式下都原生支持它；经典 worker 在开发模式下
 * 会被 Vite 当成 ES 模块发出去，浏览器直接报 "Cannot use import statement outside a module"。
 *
 * 代价是 module worker 里没有可用的 importScripts。MediaPipe 的加载函数是这样写的：
 *
 *   if ("function" != typeof importScripts) { 走 document.createElement("script") }
 *   try { importScripts(url) }
 *   catch (e) { if (!(e instanceof TypeError)) throw e; self.import ? await self.import(url) : await import(url) }
 *
 * 最后那条 `self.import` 分支就是官方给 module worker 留的钩子，这里接管它。
 *
 * 光有钩子还不够，得配合 HandTracker 里的 `wasmModule: true`：
 * 经典版 vision_wasm_internal.js 是**非严格模式**的产物，里面 `custom_dbg` 靠 Annex B 的
 * 块级函数提升才成立，当成 ES 模块（严格模式）加载会直接 ReferenceError: custom_dbg is not defined。
 * 模块版 vision_wasm_module_internal.js 末尾会自己写
 *   globalThis.ModuleFactory = ModuleFactory; globalThis.custom_dbg = ...; export default ModuleFactory;
 * 严格模式下也是干净的。
 *
 * 唯一要补的是「重复创建」：MediaPipe 建完模型会执行 self.ModuleFactory = self.Module = void 0，
 * 而模块只会执行一次，GPU 失败回退 CPU 时全局变量已经没了，会报 "ModuleFactory not set."。
 * 所以这里缓存模块命名空间，每次调用都把工厂重新挂回去。
 */
let wasmModule: Promise<{ default: unknown }> | null = null;

function loadWasmModule(url: string): Promise<{ default: unknown }> {
  if (!wasmModule) {
    // 必须先转成绝对 URL：Vite 开发模式会给动态 import 套一层 __vite__injectQuery(url, 'import')，
    // 而它只对以 "." / "/" 开头的地址追加 ?import（公共目录里的文件会因此 500）。
    // 绝对 URL 会被原样返回，正好绕开。
    const absolute = new URL(url, scope.location.href).href;
    wasmModule = import(/* @vite-ignore */ absolute) as Promise<{ default: unknown }>;
    // 失败不缓存，下次创建（比如 GPU 失败后回退 CPU）还能重试
    wasmModule.catch(() => {
      wasmModule = null;
    });
  }
  return wasmModule;
}

/** 保证 MediaPipe 在 module worker 里走我们这条加载路径 */
scope.importScripts = () => {
  throw new TypeError('module worker 不支持 importScripts');
};
scope.import = async (url: string): Promise<void> => {
  const factory = (await loadWasmModule(String(url))).default;
  if (typeof factory !== 'function') throw new Error('wasm 运行时没有导出 ModuleFactory');
  scope.ModuleFactory = factory;
  if (typeof scope.custom_dbg !== 'function') scope.custom_dbg = console.warn.bind(console);
};

async function init(request: Extract<WorkerRequest, { type: 'init' }>): Promise<void> {
  if (initializing) return;
  initializing = true;
  try {
    // HandTracker.create 内部会先接管网络再加载会往外上报的库，顺序与主线程一致
    const created = await HandTracker.create({
      wasmBaseUrl: request.wasmBaseUrl,
      modelUrl: request.modelUrl,
      // 后台线程只能加载 ES 模块版 wasm 运行时，见上方说明
      wasmModule: true,
      delegate: request.delegate,
      autoFallback: request.autoFallback,
      numHands: request.numHands,
      minHandDetectionConfidence: request.minHandDetectionConfidence,
      minHandPresenceConfidence: request.minHandPresenceConfidence,
      minTrackingConfidence: request.minTrackingConfidence,
      createTimeoutMs: request.createTimeoutMs,
    });
    tracker = created;
    warmedUp = false;
    post({
      type: 'ready',
      delegate: created.delegate,
      fellBack: created.fellBack,
      importMs: created.timings.importMs,
      createMs: created.timings.createMs,
    });
  } catch (error) {
    post({ type: 'init-error', message: error instanceof Error ? error.message : String(error) });
  } finally {
    initializing = false;
  }
}

function runFrame(request: Extract<WorkerRequest, { type: 'frame' }>): void {
  const { id, bitmap, timestamp } = request;
  const engine = tracker;
  if (!engine) {
    bitmap.close();
    post({ type: 'error', id, message: '识别模型尚未就绪' });
    return;
  }
  const started = performance.now();
  try {
    const observations = engine.detectSource(bitmap, timestamp);
    const engineMs = performance.now() - started;
    const warmup = !warmedUp;
    warmedUp = true;
    post({ type: 'result', id, observations, engineMs, warmup });
  } catch (error) {
    post({ type: 'error', id, message: error instanceof Error ? error.message : String(error) });
  } finally {
    // 位图已经转移到这里，用完必须显式释放，否则每帧漏一块显存 / 内存
    bitmap.close();
  }
}
