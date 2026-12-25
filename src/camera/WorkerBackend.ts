/**
 * 后台线程推理后端：与 HandTracker 提供同一套接口（detect / close / delegate / fellBack），
 * 但推理发生在 Worker 里，detect 返回的是 Promise。
 *
 * 主线程每帧只做两件事：把 <video> 截成 ImageBitmap（640×480 约 1～3ms，走 GPU 拷贝），
 * 再把位图转移给 Worker（零拷贝）。推理再慢也占不到渲染循环的时间。
 *
 * 同一时刻只允许一帧在飞：上一帧还没回来时新的帧直接丢掉（摄像头每 33ms 就来一帧，
 * 排队只会让延迟越积越大）。丢帧由调用方（HandTrackingSession）判断，这里只做防御。
 */
import type { HandObservation } from '../gesture/types';
import type { Delegate, HandTrackerOptions, HandTrackerTimings } from './HandTracker';
import type { WorkerRequest, WorkerResponse } from './workerProtocol';

/** 一次推理的耗时分解（毫秒）：取帧 / Worker 里推理本身 / 其余（线程往返 + 主线程忙完才处理消息） */
export interface BackendLatency {
  bitmapMs: number;
  engineMs: number;
  totalMs: number;
}

/** 保留的耗时样本数（联调与性能测量用） */
const LATENCY_WINDOW = 90;

interface Pending {
  resolve: (observations: HandObservation[]) => void;
  reject: (error: unknown) => void;
  sentAt: number;
  bitmapMs: number;
}

export class WorkerBackend {
  readonly threaded = true;
  readonly delegate: Delegate;
  readonly fellBack: boolean;
  readonly timings: HandTrackerTimings;
  /** 最近若干次推理的耗时分解，供性能测量脚本读取 */
  readonly latencies: BackendLatency[] = [];

  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;

  private constructor(worker: Worker, ready: { delegate: Delegate; fellBack: boolean; importMs: number; createMs: number }) {
    this.worker = worker;
    this.delegate = ready.delegate;
    this.fellBack = ready.fellBack;
    this.timings = { importMs: ready.importMs, createMs: ready.createMs };
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => this.onMessage(event.data);
    worker.onerror = (event) => this.onFatal(event.message || '识别线程异常');
  }

  /** 拉起 Worker 并等模型就绪。失败时抛出（调用方可以退回主线程推理） */
  static async create(options: HandTrackerOptions): Promise<WorkerBackend> {
    if (typeof Worker !== 'function') throw new Error('当前环境不支持 Worker');
    // 必须是 **module** worker：Vite 开发模式不会为经典 worker 打包，会把 .ts 当成 ES 模块发出去，
    // 浏览器报 "Cannot use import statement outside a module"，后台线程直接失效。
    // module worker 里没有可用的 importScripts，wasm 运行时的加载由 handWorker 里的
    // self.import 钩子接管（细节见 handWorker.ts 顶部说明）。
    const worker = new Worker(new URL('./handWorker.ts', import.meta.url), {
      type: 'module',
      name: 'hand-tracker',
    });
    const createTimeoutMs = options.createTimeoutMs ?? 15000;

    const ready = await new Promise<{ delegate: Delegate; fellBack: boolean; importMs: number; createMs: number }>(
      (resolve, reject) => {
        // GPU 失败会回退 CPU，最坏情况要走两遍创建流程，超时按两倍算
        const timer = setTimeout(() => {
          cleanup();
          worker.terminate();
          reject(new Error(`识别线程在 ${createTimeoutMs * 2 + 8000}ms 内没有就绪`));
        }, createTimeoutMs * 2 + 8000);
        const cleanup = (): void => {
          clearTimeout(timer);
          worker.onmessage = null;
          worker.onerror = null;
        };
        worker.onerror = (event) => {
          cleanup();
          worker.terminate();
          reject(new Error(event.message || '识别线程启动失败'));
        };
        worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
          const message = event.data;
          if (message.type === 'ready') {
            cleanup();
            resolve(message);
          } else if (message.type === 'init-error') {
            cleanup();
            worker.terminate();
            reject(new Error(message.message));
          }
        };

        const request: WorkerRequest = {
          type: 'init',
          wasmBaseUrl: options.wasmBaseUrl,
          modelUrl: options.modelUrl,
          delegate: options.delegate ?? 'GPU',
          autoFallback: options.autoFallback !== false,
          numHands: options.numHands ?? 2,
          minHandDetectionConfidence: options.minHandDetectionConfidence ?? 0.6,
          minHandPresenceConfidence: options.minHandPresenceConfidence ?? 0.6,
          minTrackingConfidence: options.minTrackingConfidence ?? 0.5,
          createTimeoutMs,
        };
        worker.postMessage(request);
      },
    );

    return new WorkerBackend(worker, ready);
  }

  /** 是否还有一帧在推理（调用方据此丢帧） */
  get busy(): boolean {
    return this.pending.size > 0;
  }

  /**
   * 对一帧画面做推理。取帧失败（画面还没解码好）时返回空结果而不是抛错：
   * 那是「这一帧没算」而不是「识别坏了」，不该触发重建模型。
   */
  async detect(source: HTMLVideoElement, timestampMs: number): Promise<HandObservation[]> {
    if (this.closed) return [];
    const started = performance.now();
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(source);
    } catch {
      return [];
    }
    const bitmapMs = performance.now() - started;
    if (this.closed) {
      bitmap.close();
      return [];
    }
    const id = this.nextId++;
    return new Promise<HandObservation[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, sentAt: started, bitmapMs });
      const request: WorkerRequest = { type: 'frame', id, bitmap, timestamp: timestampMs };
      try {
        this.worker.postMessage(request, [bitmap]);
      } catch (error) {
        this.pending.delete(id);
        bitmap.close();
        reject(error);
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
    for (const [, pending] of this.pending) pending.resolve([]);
    this.pending.clear();
  }

  private onMessage(message: WorkerResponse): void {
    if (message.type === 'result') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      const totalMs = performance.now() - pending.sentAt;
      if (!message.warmup) {
        // 预热那一次（着色器编译）不进统计，否则耗时读数会被几秒钟的样本带偏
        this.latencies.push({ bitmapMs: pending.bitmapMs, engineMs: message.engineMs, totalMs });
        if (this.latencies.length > LATENCY_WINDOW) this.latencies.shift();
      }
      pending.resolve(message.observations);
    } else if (message.type === 'error') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      pending.reject(new Error(message.message));
    }
  }

  /** Worker 整体崩了（wasm 崩溃、上下文丢失）：把等待中的请求全部拒绝，由会话决定是否重建 */
  private onFatal(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) pending.reject(new Error(reason));
    this.pending.clear();
  }
}
