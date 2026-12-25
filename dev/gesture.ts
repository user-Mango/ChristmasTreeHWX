/**
 * 手势联调页：真实摄像头 → CameraManager + HandTrackingSession → GestureController 的输出可视化，
 * 外加「录制」（把每次推理的原始观测落成 JSON）与「回放」（按时间戳把 JSON 重放给控制器）。
 *
 * 它是手势子系统的验收工具：模型是否从本地加载、实际用的推理后端、推理帧率与耗时、
 * 每只手的标签 / 张开程度 / 捏合距离比 / 速度、聚合输出、事件，以及「识别全程不出网」的证据
 * （网络守卫每拦截一个外部请求都会记进右下角的日志和 window.__gesture.snapshot().blocked）。
 *
 * URL 参数：
 *   ?auto=1          打开页面就自动启动摄像头（给截图探针用）
 *   ?delegate=CPU    期望的推理后端（默认 GPU，不可用时自动回退）
 *   ?camera=名称     用哪个摄像头（设备名的一部分，比如 ?camera=Integrated；不给则用浏览器默认设备）
 *   ?rec=1           会话一启动就开始录制
 *   ?stopAfter=毫秒  启动后过这么久自动停止（验证摄像头被彻底释放）
 *
 * 调试句柄 window.__gesture：snapshot() / start() / stop() / switch() / recording / replay，
 * 配合 scripts/probe.mjs 的 --eval 使用。
 */
import { CameraManager, CameraManagerError } from '../src/camera/CameraManager';
import { HandTrackingSession, type SessionOptions } from '../src/camera/HandTrackingSession';
import type { Delegate } from '../src/camera/HandTracker';
import {
  appendFrame,
  createRecording,
  parseRecording,
  recordingFps,
  type HandRecording,
  type RecordedFrame,
} from '../src/camera/HandRecording';
import { CAMERA_STATUS_ZH, type CameraStatus } from '../src/camera/types';
import { GestureController } from '../src/gesture/GestureController';
import type { GestureEvent, GestureLabel, GestureOutput, HandFrame, Handedness, TrackerPhase } from '../src/gesture/types';

const BASE = import.meta.env.BASE_URL;

const PHASE_ZH: Record<TrackerPhase, string> = {
  off: '未启动',
  loading: '正在加载模型…',
  searching: '正在找手…',
  tracking: '正在追踪',
};
const GESTURE_ZH: Record<GestureLabel, string> = {
  none: '无',
  fist: '握拳',
  open: '张开',
  pinch: '捏合',
  point: '指向',
};
const HAND_ZH: Record<Handedness, string> = { Left: '左手', Right: '右手' };

/** 骨骼连接关系（MediaPipe 的 21 点序号）与配色 */
const CONNECTIONS: Array<[number, number, keyof typeof COLOR]> = [
  [0, 1, 'thumb'], [1, 2, 'thumb'], [2, 3, 'thumb'], [3, 4, 'thumb'],
  [0, 5, 'palm'], [5, 6, 'index'], [6, 7, 'index'], [7, 8, 'index'],
  [5, 9, 'palm'], [9, 10, 'finger'], [10, 11, 'finger'], [11, 12, 'finger'],
  [9, 13, 'palm'], [13, 14, 'finger'], [14, 15, 'finger'], [15, 16, 'finger'],
  [13, 17, 'palm'], [17, 18, 'finger'], [18, 19, 'finger'], [19, 20, 'finger'],
  [0, 17, 'palm'],
];
const COLOR = { thumb: '#ffd27a', index: '#7dffb0', finger: '#6fc3ff', palm: 'rgba(160,210,255,.55)' } as const;

/* ---------------------------------------- 调试句柄的类型 ---------------------------------------- */

interface Snapshot {
  running: boolean;
  busy: boolean;
  phase: TrackerPhase;
  camera: CameraStatus;
  cameraMessage: string;
  delegate: Delegate | null;
  requestedDelegate: Delegate;
  fellBack: boolean;
  inferenceFps: number;
  inferenceMs: number;
  stride: number;
  loadTimings: { importMs: number; createMs: number } | null;
  videoSize: { width: number; height: number };
  output: GestureOutput | null;
  /** 每只手的捏合距离比（拇指尖-食指尖距离 / 手尺度），由输出里的关键点算出 */
  pinchRatio: [number | null, number | null];
  eventCounts: Record<string, number>;
  /** 被网络守卫拦截的外部请求 */
  blocked: Array<{ t: number; url: string }>;
  /** 上一段真实摄像头会话的统计（停止之后仍可查：验证后端、加载耗时、帧率） */
  lastRun: RunStats | null;
  /** 当前在用的摄像头（track.label）；没开时为空字符串 */
  cameraDevice: string;
  /** 下拉框当前选的摄像头（deviceId，或 URL 参数 / 手输的名称片段；空 = 默认设备） */
  cameraWanted: string;
  /** 系统里的摄像头（授权之后才有名称） */
  cameras: Array<{ deviceId: string; label: string }>;
  /** 逐次推理的耗时记录（最近的在后；预热的那一次 warmup = true） */
  inference: {
    warmupMs: number | null;
    count: number;
    /** 除预热之外最慢的一次 */
    slowestMs: number;
    /** 最近 120 次 */
    recent: Array<{ at: number; ms: number; warmup: boolean }>;
    /** 当前 landmarker 的全部记录（至多 2000 条）：统计整段时间的帧率用 */
    log: Array<{ at: number; ms: number; warmup: boolean }>;
  };
  /** tracker 各阶段的切换时刻（performance.now()） */
  phaseLog: Array<{ at: number; phase: TrackerPhase }>;
  recording: { active: boolean; frames: number; durationMs: number };
  lastRecording: { frames: number; durationMs: number; fps: number } | null;
  replay: { active: boolean; frame: number; frames: number };
  /** 摄像头 track 的真实状态（停止后应为空数组） */
  tracks: Array<{ kind: string; readyState: string; label: string; width?: number; height?: number; frameRate?: number }>;
  /** 摄像头实际出帧率（最近约 1 秒） */
  videoFps: number;
}

interface RunStats {
  requested: Delegate;
  delegate: Delegate;
  fellBack: boolean;
  loadTimings: { importMs: number; createMs: number } | null;
  /** 新建 landmarker 后第一次推理（预热）的耗时；没推理过为 null */
  warmupMs: number | null;
  videoSize: { width: number; height: number };
  /** 会话期间见到的最高推理帧率 / 最高与最低单帧耗时（滑动平均的极值） */
  peakFps: number;
  minInferenceMs: number;
  maxInferenceMs: number;
  /** 除预热之外最慢的一次推理（毫秒） */
  slowestMs: number;
  /** 识别到手的输出帧数 / 总输出帧数 */
  framesWithHand: number;
  frames: number;
  /** 从点「启动」到第一帧带手的输出用了多久（没见到手为 null） */
  firstHandAfterMs: number | null;
  durationMs: number;
  startedAt: number;
}

interface GestureDebugHandle {
  snapshot(): Snapshot;
  start(): Promise<void>;
  stop(): Promise<void>;
  switch(delegate: Delegate): Promise<void>;
  recording: {
    start(): void;
    stop(): void;
    /** 最近一段录制的 JSON 文本 */
    json(): string | null;
  };
  replay: {
    load(text: string): void;
    play(): void;
    stop(): void;
  };
}

declare global {
  interface Window {
    __gesture: GestureDebugHandle;
  }
}

/* ---------------------------------------- 页面元素 ---------------------------------------- */

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`联调页缺少元素 #${id}`);
  return element as T;
};
const video = $<HTMLVideoElement>('video');
const canvas = $<HTMLCanvasElement>('overlay');
const frame = $('frame');
const viewport = $('viewport');
const placeholder = $('placeholder');
const statusList = $<HTMLDListElement>('status');
const outputList = $<HTMLDListElement>('output');
const handsBox = $('hands');
const recordingList = $<HTMLDListElement>('recording');
const logList = $<HTMLOListElement>('log');
const logCount = $('log-count');
const headline = $('headline');
const startButton = $<HTMLButtonElement>('start');
const stopButton = $<HTMLButtonElement>('stop');
const switchButton = $<HTMLButtonElement>('switch');
const recordButton = $<HTMLButtonElement>('record');
const downloadButton = $<HTMLButtonElement>('download');
const replayPlayButton = $<HTMLButtonElement>('replay-play');
const replayStopButton = $<HTMLButtonElement>('replay-stop');
const delegateSelect = $<HTMLSelectElement>('delegate');
const cameraSelect = $<HTMLSelectElement>('camera');
const fileInput = $<HTMLInputElement>('file');
const context = canvas.getContext('2d');

const params = new URLSearchParams(location.search);
const fixed = (value: number | null | undefined, digits = 2): string =>
  typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '—';

/* ---------------------------------------- 日志与隐私拦截记录 ---------------------------------------- */

const MAX_LOG = 60;
const eventCounts: Record<string, number> = {};
const blocked: Array<{ t: number; url: string }> = [];

function log(text: string, cssClass = ''): void {
  const item = document.createElement('li');
  item.textContent = `${(performance.now() / 1000).toFixed(2).padStart(6)}s  ${text}`;
  if (cssClass) item.className = cssClass;
  logList.prepend(item);
  while (logList.children.length > MAX_LOG) logList.lastElementChild?.remove();
  logCount.textContent = `其中手势事件 ${eventCounts.total ?? 0} 个`;
}

// 网络守卫每拦下一个外部请求会用 console.info 打一行（见 src/camera/NetworkGuard.ts）。
// 这里在不改变它行为的前提下抄一份，作为「识别全程不出网」的可见证据
const originalInfo = console.info.bind(console);
console.info = (...args: unknown[]): void => {
  originalInfo(...args);
  const [first, url] = args;
  if (typeof first === 'string' && first.includes('隐私保护')) {
    blocked.push({ t: Math.round(performance.now()), url: String(url) });
    log(`已拦截发往外部的请求：${String(url)}`, 'privacy');
  }
};

function countEvent(type: string): void {
  eventCounts[type] = (eventCounts[type] ?? 0) + 1;
  eventCounts.total = (eventCounts.total ?? 0) + 1;
}

function describeEvent(event: GestureEvent): string {
  const where = 'x' in event ? `  @ (${event.x.toFixed(2)}, ${event.y.toFixed(2)})` : '';
  switch (event.type) {
    case 'burst':
      return `挥手 burst  方向 (${event.x.toFixed(2)}, ${event.y.toFixed(2)})  速度 ${event.speed.toFixed(2)}/s`;
    case 'gesture':
      return `手势 ${HAND_ZH[event.hand]} → ${GESTURE_ZH[event.gesture]}`;
    case 'pinchStart':
      return `捏合开始 pinchStart${where}`;
    case 'pinchEnd':
      return `捏合结束 pinchEnd${where}`;
    default:
      return `画面里的手：${event.count} 只`;
  }
}

/* ---------------------------------------- 状态 ---------------------------------------- */

type Mode = 'idle' | 'live' | 'replay';

const camera = new CameraManager(video);
let cameraStatus: CameraStatus = 'idle';
let cameraMessage = CAMERA_STATUS_ZH.idle;
let session: HandTrackingSession | null = null;
let requestedDelegate: Delegate = params.get('delegate') === 'CPU' ? 'CPU' : 'GPU';
/** 本次会话启动时真正交给会话的期望后端（下拉框之后被改也不影响「是否回退」的判断） */
let sessionRequested: Delegate = requestedDelegate;
let lastRun: RunStats | null = null;
/** 输出帧统计：startedAt 为 null 表示还没见到手 */
const runFrames = { total: 0, withHand: 0, startedAt: null as number | null };
/** 逐次推理的耗时（环形，最近 400 次）与阶段的切换时刻 */
const inferenceLog: Array<{ at: number; ms: number; warmup: boolean }> = [];
const phaseLog: Array<{ at: number; phase: TrackerPhase }> = [];
// URL 参数 ?camera=<名称的一部分 或 deviceId>：给截图探针用（比如 ?camera=Integrated）。
// 没有参数时下拉框只有「默认」一项，授权后再补全
const wantedCamera = (params.get('camera') ?? '').trim();
if (wantedCamera) {
  cameraSelect.append(new Option(wantedCamera, wantedCamera));
  cameraSelect.value = wantedCamera;
}
let phase: TrackerPhase = 'off';
let busy = false;
let mode: Mode = 'idle';
let latest: GestureOutput | null = null;

let recording: HandRecording | null = null;
let lastRecording: HandRecording | null = null;
let recordingFrames = 0;

let replayFrames: RecordedFrame[] = [];
/** 已载入的录制里记下的画面宽高比（合成巡演是 1，真实摄像头是画面的宽高比） */
let replayAspectValue: number | null = null;
let replay: { index: number; startedAt: number; origin: number; raf: number } | null = null;
let replayController: GestureController | null = null;

delegateSelect.value = requestedDelegate;

camera.onStatus((info) => {
  if (info.status !== cameraStatus) log(`摄像头：${info.status}（${info.message}）`);
  cameraStatus = info.status;
  cameraMessage = info.message;
  // 授权通过之后 enumerateDevices 才给出名称：这时把下拉框补全
  if (info.status === 'streaming') void refreshCameras();
});

/* ---------------------------------------- 摄像头选择 ---------------------------------------- */

/** 见过的摄像头：deviceId → 名称。选中的要是已知的 deviceId，启动时就不用再枚举一遍（本机实测枚举要 1.3 秒） */
const knownDevices = new Map<string, string>();

const videoInputs = async (): Promise<Array<MediaDeviceInfo>> => {
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput');
    for (const device of devices) if (device.deviceId) knownDevices.set(device.deviceId, device.label);
    return devices;
  } catch {
    return [];
  }
};

/**
 * 用系统里的摄像头重建下拉框，尽量保住当前的选择（按 deviceId、完整名称、名称的一部分依次匹配）。
 * 还没授权时 Chrome 只给出 label 与 deviceId 都为空的占位设备，那样的条目不列。
 * 同时只跑一份：页面加载时的刷新、启动时的解析、出画面后的补全可能撞在一起（本机枚举一次要 1.3 秒）
 */
let refreshTask: Promise<void> | null = null;
function refreshCameras(): Promise<void> {
  if (!refreshTask) {
    refreshTask = rebuildCameraOptions().finally(() => {
      refreshTask = null;
    });
  }
  return refreshTask;
}

async function rebuildCameraOptions(): Promise<void> {
  const wanted = cameraSelect.value;
  const devices = (await videoInputs()).filter((device) => device.deviceId || device.label);
  const needle = wanted.toLowerCase();
  const selected =
    devices.find((device) => device.deviceId === wanted) ??
    devices.find((device) => device.label.toLowerCase() === needle) ??
    devices.find((device) => device.label.toLowerCase().includes(needle));
  const options = [
    new Option('默认（浏览器的默认设备）', ''),
    ...devices.map((device, index) => new Option(device.label || `摄像头 ${index + 1}`, device.deviceId)),
  ];
  // 想要的设备还没列出来（名称要授权之后才可见）：把这个愿望原样留在下拉框里，启动时再按名称找一次
  if (wanted && !selected) options.push(new Option(wanted, wanted));
  cameraSelect.replaceChildren(...options);
  cameraSelect.value = selected?.deviceId ?? wanted;
}

/**
 * 把下拉框 / URL 参数里的愿望解析成 deviceId：优先按 deviceId 精确匹配，其次按名称的一部分匹配。
 * 返回 undefined = 用默认设备
 */
async function pickCamera(): Promise<{ deviceId?: string; name: string }> {
  // 正在刷新的话先等它：URL 参数给的是名称片段时，刷新会把下拉框换成真正的 deviceId
  if (refreshTask) await refreshTask;
  const wanted = cameraSelect.value.trim();
  if (!wanted) return { name: '默认设备' };
  if (knownDevices.has(wanted)) return { deviceId: wanted, name: knownDevices.get(wanted) || wanted };
  const devices = await videoInputs();
  const found =
    devices.find((device) => device.deviceId === wanted) ??
    devices.find((device) => device.label.toLowerCase().includes(wanted.toLowerCase()));
  if (found?.deviceId) return { deviceId: found.deviceId, name: found.label || wanted };
  log(
    `没有找到摄像头「${wanted}」，这次用默认设备。摄像头的名称要授权之后才看得到：启动一次后在下拉框里选好，再重新启动`,
    'bad',
  );
  return { name: '默认设备' };
}

/* ---------------------------------------- 启动 / 停止 / 切换 ---------------------------------------- */

function sessionOptions(): SessionOptions {
  return {
    video,
    // wasm 运行时与模型都是本站的同源文件（public/ 下），不从任何 CDN 取
    wasmBaseUrl: `${BASE}mediapipe/wasm`,
    modelUrl: `${BASE}models/hand_landmarker.task`,
    delegate: requestedDelegate,
    onOutput: (output) => showOutput(output),
    onPhase: (next) => {
      phase = next;
      phaseLog.push({ at: Math.round(performance.now()), phase: next });
      log(`阶段：${next}（${PHASE_ZH[next]}）`);
    },
    onDelegate: (delegate) => log(`实际推理后端：${delegate}${delegate !== requestedDelegate ? '（已自动回退）' : ''}`),
    onError: (error) => log(`识别出错：${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`, 'bad'),
    onInference: (info) => {
      inferenceLog.push({ at: Math.round(info.at), ms: Math.round(info.elapsedMs * 10) / 10, warmup: info.warmup });
      // 留够 45 秒的量（30fps 也有 1350 条），统计整段时间的帧率时不用再累加
      if (inferenceLog.length > 2000) inferenceLog.shift();
      if (lastRun && !info.warmup) lastRun.slowestMs = Math.max(lastRun.slowestMs, info.elapsedMs);
      if (info.warmup) {
        log(
          `首帧预热 ${info.elapsedMs.toFixed(0)}ms（GPU 要编译着色器、分配缓冲；之后单帧会快很多，期间主线程被占用）`,
          info.elapsedMs > 1000 ? 'bad' : '',
        );
      }
    },
    onObservations: (observations, timestamp) => {
      if (!recording) return;
      appendFrame(recording, timestamp, observations);
      recordingFrames++;
    },
  };
}

function showFailure(message: string): void {
  placeholder.classList.add('error');
  placeholder.querySelector('strong')!.textContent = message;
  placeholder.style.display = '';
}

function restorePlaceholder(): void {
  placeholder.classList.remove('error');
  placeholder.querySelector('strong')!.textContent = '手势识别全程在本地浏览器完成，画面不会上传';
  placeholder.style.display = '';
}

async function start(): Promise<void> {
  if (busy || session?.running) return;
  // 已载入的回放保留：停掉摄像头后还能再放
  stopReplay(false);
  busy = true;
  requestedDelegate = delegateSelect.value === 'CPU' ? 'CPU' : 'GPU';
  setButtons();
  restorePlaceholder();
  placeholder.querySelector('strong')!.textContent = '正在启动摄像头…';
  const startedAt = performance.now();
  phaseLog.length = 0;
  inferenceLog.length = 0;
  log(`启动摄像头（期望后端 ${requestedDelegate}）`);
  const picked = await pickCamera();
  camera.setDevice(picked.deviceId ?? null);
  if (picked.deviceId) log(`使用摄像头：${picked.name}`);
  try {
    await camera.start();
  } catch (error) {
    const message = error instanceof CameraManagerError ? error.message : String(error);
    showFailure(message);
    log(`摄像头启动失败：${message}`, 'bad');
    busy = false;
    setButtons();
    return;
  }
  placeholder.style.display = 'none';
  log(`摄像头出画面：${camera.label || '（未拿到设备名称）'}`);
  try {
    session = await HandTrackingSession.start(sessionOptions());
  } catch (error) {
    session = null;
    await camera.stop();
    const message = error instanceof Error ? error.message : String(error);
    showFailure(message);
    log(`手势识别启动失败：${message}`, 'bad');
    busy = false;
    setButtons();
    return;
  }
  const timings = session.loadTimings;
  log(
    `模型就绪：加载库 ${fixed(timings?.importMs, 0)}ms，创建 landmarker ${fixed(timings?.createMs, 0)}ms，` +
      `画面 ${session.videoSize.width}×${session.videoSize.height}，启动共 ${Math.round(performance.now() - startedAt)}ms`,
  );
  sessionRequested = requestedDelegate;
  lastRun = {
    requested: requestedDelegate,
    delegate: session.delegate,
    fellBack: session.fellBack,
    loadTimings: timings ? { importMs: timings.importMs, createMs: timings.createMs } : null,
    warmupMs: null,
    videoSize: session.videoSize,
    peakFps: 0,
    minInferenceMs: Number.POSITIVE_INFINITY,
    maxInferenceMs: 0,
    slowestMs: 0,
    framesWithHand: 0,
    frames: 0,
    firstHandAfterMs: null,
    durationMs: 0,
    startedAt,
  };
  runFrames.total = 0;
  runFrames.withHand = 0;
  runFrames.startedAt = null;
  mode = 'live';
  latest = null;
  busy = false;
  setButtons();
  if (params.get('rec') === '1') startRecording();
  const stopAfter = Number(params.get('stopAfter') ?? '0');
  if (Number.isFinite(stopAfter) && stopAfter > 0) {
    log(`${stopAfter}ms 后自动停止（验证摄像头释放）`);
    setTimeout(() => void stop(), stopAfter);
  }
}

async function stop(): Promise<void> {
  const active = session;
  session = null;
  if (recording) stopRecording();
  if (lastRun) lastRun.durationMs = performance.now() - lastRun.startedAt;
  stopReplay(false);
  await active?.stop();
  // 摄像头由本页管理：会话停掉之后必须把摄像头也彻底释放
  await camera.stop();
  if (mode !== 'idle') log('已停止，摄像头已释放');
  mode = 'idle';
  phase = 'off';
  latest = null;
  restorePlaceholder();
  setButtons();
}

async function switchDelegate(delegate: Delegate): Promise<void> {
  const active = session;
  if (!active?.running) {
    requestedDelegate = delegate;
    delegateSelect.value = delegate;
    log(`未在运行：期望后端记为 ${delegate}，下次启动生效`);
    return;
  }
  log(`切换后端 → ${delegate}`);
  busy = true;
  setButtons();
  try {
    await active.switchDelegate(delegate);
    // 手动切换不自动回退：成了就是用户要的那个
    requestedDelegate = delegate;
    delegateSelect.value = delegate;
    sessionRequested = delegate;
    if (lastRun) {
      lastRun.requested = delegate;
      lastRun.delegate = active.delegate;
      lastRun.fellBack = active.fellBack;
      const timings = active.loadTimings;
      lastRun.loadTimings = timings ? { importMs: timings.importMs, createMs: timings.createMs } : null;
      // 切换后是一个新的 landmarker：帧率、耗时与预热都重新统计
      inferenceLog.length = 0;
      lastRun.peakFps = 0;
      lastRun.minInferenceMs = Number.POSITIVE_INFINITY;
      lastRun.maxInferenceMs = 0;
      lastRun.slowestMs = 0;
      lastRun.warmupMs = null;
    }
  } catch (error) {
    // 失败时会话继续用原来的后端：下拉框退回实际在用的那个
    requestedDelegate = active.delegate;
    delegateSelect.value = active.delegate;
    log(`切换到 ${delegate} 失败，继续用 ${active.delegate}：${error instanceof Error ? error.message : String(error)}`, 'bad');
  } finally {
    busy = false;
    setButtons();
  }
}

function setButtons(): void {
  const running = session?.running === true;
  startButton.disabled = busy || running;
  stopButton.disabled = !running && mode === 'idle';
  switchButton.disabled = !running || busy;
  recordButton.disabled = !running || recording !== null;
  recordButton.textContent = recording ? '● 录制中（点击结束并下载）' : '● 录制';
  downloadButton.disabled = !lastRecording;
  replayPlayButton.disabled = replayFrames.length === 0 || replay !== null;
  replayStopButton.disabled = !replay;
}

/* ---------------------------------------- 输出展示 ---------------------------------------- */

function showOutput(output: GestureOutput): void {
  latest = output;
  for (const event of output.events) {
    countEvent(event.type);
    log(describeEvent(event), 'event');
  }
  // 只统计真实摄像头会话的输出（回放是另一套控制器）
  if (mode !== 'live' || !session) return;
  runFrames.total++;
  if (output.handCount === 0) return;
  runFrames.withHand++;
  if (runFrames.startedAt === null) {
    runFrames.startedAt = performance.now();
    if (lastRun) lastRun.firstHandAfterMs = runFrames.startedAt - lastRun.startedAt;
    log(`第一次检测到手：启动后 ${Math.round(runFrames.startedAt - (lastRun?.startedAt ?? runFrames.startedAt))}ms`);
  }
}

/** 推理帧率与耗时的极值（会话给的是滑动平均，这里记会话期间的峰值与谷值） */
function trackRunStats(): void {
  const live = session;
  if (!live || !lastRun) return;
  lastRun.warmupMs = live.warmupMs;
  // 刚启动时窗口里只有一两次推理，帧率还没稳：至少推满 10 次再记
  if (live.inferenceFps > 0) lastRun.peakFps = Math.max(lastRun.peakFps, live.inferenceFps);
  if (live.inferenceMs > 0) {
    lastRun.minInferenceMs = Math.min(lastRun.minInferenceMs, live.inferenceMs);
    lastRun.maxInferenceMs = Math.max(lastRun.maxInferenceMs, live.inferenceMs);
  }
  lastRun.frames = runFrames.total;
  lastRun.framesWithHand = runFrames.withHand;
}

/** 画面宽 / 高：真实摄像头取视频尺寸，回放取录制里记下的宽高比 */
function frameAspect(): number {
  if (mode === 'replay') return replayAspectValue ?? 1;
  return video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 1;
}

/**
 * 让画框的宽高比等于画面，并整体放进可视区域：画面与画布一样大，没有黑边，骨骼与画面天然对齐。
 * 只在定时器与窗口尺寸变化时调用——读写布局会强制重排，不放进逐帧绘制里。
 */
function fitFrame(): void {
  const styles = getComputedStyle(viewport);
  const availableWidth = viewport.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight);
  const availableHeight = viewport.clientHeight - parseFloat(styles.paddingTop) - parseFloat(styles.paddingBottom);
  if (availableWidth <= 0 || availableHeight <= 0) return;
  const aspect = mode === 'idle' ? 4 / 3 : frameAspect();
  const scale = Math.min(availableWidth / aspect, availableHeight);
  const width = Math.round(aspect * scale);
  const height = Math.round(scale);
  const box = frame.getBoundingClientRect();
  if (Math.round(box.width) !== width || Math.round(box.height) !== height) {
    frame.style.width = `${width}px`;
    frame.style.height = `${height}px`;
  }
}

/** 捏合距离比：拇指尖-食指尖距离 / 手尺度（腕 → 中指根）。关键点按宽高分别归一化，x 要乘宽高比 */
function pinchRatioOf(hand: HandFrame | null): number | null {
  if (!hand || hand.landmarks.length !== 21) return null;
  const aspect = frameAspect();
  const [thumb, index, wrist, middle] = [hand.landmarks[4], hand.landmarks[8], hand.landmarks[0], hand.landmarks[9]];
  const distance = Math.hypot((thumb.x - index.x) * aspect, thumb.y - index.y);
  const scale = Math.hypot((wrist.x - middle.x) * aspect, wrist.y - middle.y);
  return scale > 1e-6 ? distance / scale : null;
}

function renderKV(list: HTMLDListElement, rows: Array<[string, string]>): void {
  list.replaceChildren(
    ...rows.flatMap(([key, value]) => {
      const term = document.createElement('dt');
      term.textContent = key;
      const description = document.createElement('dd');
      description.textContent = value;
      return [term, description];
    }),
  );
}

function emptyNote(text: string): HTMLElement {
  const note = document.createElement('div');
  note.className = 'empty';
  note.textContent = text;
  return note;
}

function recordingDurationOf(value: HandRecording): number {
  const first = value.frames[0];
  const last = value.frames[value.frames.length - 1];
  return first && last ? last.t - first.t : 0;
}

function renderPanels(): void {
  const live = session;
  const output = latest;
  const hands = output?.hands ?? [null, null];
  const present = hands.filter((hand): hand is HandFrame => hand !== null);
  const primary = present.find((hand) => hand.hand === 'Right') ?? present[0] ?? null;

  renderKV(statusList, [
    ['阶段', `${phase}（${PHASE_ZH[phase]}）`],
    ['模式', mode === 'live' ? '真实摄像头' : mode === 'replay' ? '回放' : '未启动'],
    ['摄像头', `${cameraStatus}（${cameraMessage}）`],
    ['设备', camera.label || '—'],
    // 出帧率是摄像头实际送来的画面帧数，推理帧率是识别循环跑的次数（上限 30，推理慢时会隔帧）
    ['出帧 / 推理', live ? `${fixed(videoFpsValue, 1)} fps / ${fixed(live.inferenceFps, 1)} fps` : '—'],
    ['推理后端', live ? `${live.delegate}${live.fellBack ? `（由 ${sessionRequested} 回退）` : ''}` : '—'],
    ['推理耗时', live ? `${fixed(live.inferenceMs, 1)} ms（中位数）` : '—'],
    ['隔帧步长', live ? `${live.stride}（1 = 每帧）` : '—'],
    ['加载耗时', live?.loadTimings ? `库 ${live.loadTimings.importMs.toFixed(0)} ms · landmarker ${live.loadTimings.createMs.toFixed(0)} ms` : '—'],
    // 首帧预热：模型加载完之后的第一次推理（着色器编译、缓冲分配），可能明显偏慢，不算在推理耗时里
    ['首帧预热', live ? (live.warmupMs === null ? '预热中…' : `${live.warmupMs.toFixed(0)} ms`) : '—'],
    ['画面尺寸', live && live.videoSize.width ? `${live.videoSize.width} × ${live.videoSize.height}` : '—'],
    ['拦截外部请求', `${blocked.length} 个`],
  ]);

  renderKV(outputList, [
    ['手数', output ? `${output.handCount}` : '—'],
    ['morphTarget', output ? fixed(output.morphTarget ?? Number.NaN, 3) : '—'],
    ['nav', output ? `${output.nav.active ? '激活' : '未激活'}  dx ${fixed(output.nav.dx, 3)}  dy ${fixed(output.nav.dy, 3)}` : '—'],
    ['pinchZoom', output ? `${output.pinchZoom.active ? '激活' : '未激活'}  scale ${fixed(output.pinchZoom.scale, 3)}` : '—'],
    ['pointer', output ? `${output.pointer.active ? '激活' : '未激活'}  (${fixed(output.pointer.x)}, ${fixed(output.pointer.y)})${output.pointer.pinching ? '  捏合中' : ''}` : '—'],
    ['事件计数', Object.keys(eventCounts).length ? JSON.stringify(eventCounts) : '—'],
  ]);

  if (present.length === 0) {
    handsBox.replaceChildren(emptyNote('还没有检测到手'));
  } else {
    handsBox.replaceChildren(
      ...hands.flatMap((hand, index) => {
        if (!hand) return [];
        const box = document.createElement('div');
        box.className = `hand ${hand.hand === 'Left' ? 'left' : 'right'}`;
        const title = document.createElement('div');
        title.className = 'title';
        const name = document.createElement('span');
        name.textContent = `[${index}] ${HAND_ZH[hand.hand]}  #${hand.id}`;
        const gesture = document.createElement('span');
        gesture.textContent = `${GESTURE_ZH[hand.gesture]}${hand.pinching ? ' · 捏合中' : ''}`;
        gesture.style.color = hand.pinching ? '#ffd27a' : '#7dffb0';
        title.append(name, gesture);
        const opennessBar = document.createElement('div');
        opennessBar.className = 'bar';
        opennessBar.append(barFill(hand.openness));
        const detail = document.createElement('div');
        detail.textContent = `openness ${fixed(hand.openness)}   捏合距离比 ${fixed(pinchRatioOf(hand))}   捏合强度 ${fixed(hand.pinch)}`;
        const pinchBar = document.createElement('div');
        pinchBar.className = 'bar pinch';
        pinchBar.append(barFill(hand.pinch));
        const speed = document.createElement('div');
        speed.textContent = `指针 (${fixed(hand.x)}, ${fixed(hand.y)})   速度 ${fixed(hand.speed)}/s   置信度 ${fixed(hand.confidence)}`;
        box.append(title, opennessBar, detail, pinchBar, speed);
        return [box];
      }),
    );
  }

  renderKV(recordingList, [
    ['录制', recording ? `进行中 · ${recordingFrames} 帧 · ${(recordingDurationOf(recording) / 1000).toFixed(1)}s` : '未录制'],
    [
      '上一段录制',
      lastRecording ? `${lastRecording.frames.length} 帧 · ${(recordingDurationOf(lastRecording) / 1000).toFixed(1)}s · ${recordingFps(lastRecording).toFixed(1)} fps` : '—',
    ],
    ['回放', replay ? `播放中 · 第 ${replay.index}/${replayFrames.length} 帧` : replayFrames.length ? `已载入 ${replayFrames.length} 帧` : '未载入'],
  ]);

  headline.textContent = [
    mode === 'replay' ? `回放中 · 第 ${replay?.index ?? 0}/${replayFrames.length} 帧` : PHASE_ZH[phase],
    live ? `${live.delegate}${live.fellBack ? '（回退）' : ''} · 出帧 ${fixed(videoFpsValue, 0)}fps · 推理 ${fixed(live.inferenceFps, 0)}fps · ${fixed(live.inferenceMs, 0)}ms` : '',
    output && output.handCount ? `${output.handCount} 只手${primary ? ` · ${GESTURE_ZH[primary.gesture]}` : ''} · morph ${fixed(output.morphTarget ?? Number.NaN, 2)}` : '',
    output?.pinchZoom.active ? `缩放 ×${fixed(output.pinchZoom.scale, 2)}` : '',
    blocked.length ? `已拦截 ${blocked.length} 个外部请求` : '',
  ]
    .filter(Boolean)
    .join('  ·  ');
}

function barFill(value: number): HTMLElement {
  const fill = document.createElement('i');
  fill.style.width = `${Math.round(Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0)) * 100)}%`;
  return fill;
}

/* ---------------------------------------- 录制 ---------------------------------------- */

function startRecording(): void {
  if (!session?.running || recording) return;
  const size = session.videoSize;
  recording = createRecording({
    source: 'camera',
    aspect: size.width && size.height ? size.width / size.height : undefined,
  });
  recordingFrames = 0;
  log('开始录制：每次推理的原始关键点（不含图像）');
  setButtons();
}

function stopRecording(download = false): void {
  if (!recording) return;
  const finished = recording;
  recording = null;
  finished.fps = recordingFps(finished);
  lastRecording = finished;
  log(`录制结束：${finished.frames.length} 帧，${(recordingDurationOf(finished) / 1000).toFixed(1)}s，平均 ${finished.fps.toFixed(1)} fps`);
  if (download) downloadRecording();
  setButtons();
}

function recordingJson(): string | null {
  return lastRecording ? JSON.stringify(lastRecording) : null;
}

function downloadRecording(): void {
  const text = recordingJson();
  if (!text) return;
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `gesture-recording-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------------------------------------- 回放 ---------------------------------------- */

/** 载入一段录制（JSON 文本）。之后点「播放回放」或 __gesture.replay.play() */
function loadReplay(text: string): void {
  let parsed: HandRecording;
  try {
    parsed = parseRecording(JSON.parse(text));
  } catch (error) {
    log(`回放文件无法解析：${error instanceof Error ? error.message : String(error)}`, 'bad');
    return;
  }
  stopReplay();
  replayFrames = parsed.frames;
  replayAspectValue = parsed.aspect ?? null;
  log(`已载入回放：${replayFrames.length} 帧，来源 ${parsed.source}${parsed.aspect ? `，宽高比 ${parsed.aspect.toFixed(2)}` : ''}`);
  setButtons();
}

/**
 * 按录制时的时间戳重放：控制器拿到的 timestamp = 现在 +（该帧录制时刻 − 首帧时刻），
 * 所以速度、去抖、超时都按录制时的真实节奏发生。
 */
function playReplay(): void {
  if (!replayFrames.length) return;
  if (session?.running) {
    // 同一时间只展示一路输出：回放前先停掉摄像头会话
    void stop().then(playReplay);
    return;
  }
  stopReplay(false);
  // 回放用的控制器与正式会话是同一套默认参数；宽高比沿用录制时的画面
  replayController = new GestureController(replayAspectValue ? { aspectRatio: replayAspectValue } : {});
  replay = { index: 0, startedAt: performance.now(), origin: replayFrames[0].t, raf: 0 };
  mode = 'replay';
  phase = 'searching';
  latest = null;
  placeholder.style.display = 'none';
  setButtons();
  log('开始回放：按录制时的时间戳重放给控制器');
  const step = (): void => {
    if (!replay || !replayController) return;
    const elapsed = performance.now() - replay.startedAt;
    // 画面刷新率低于录制帧率时，一次补上落后的几帧
    while (replay.index < replayFrames.length && replayFrames[replay.index].t - replay.origin <= elapsed) {
    const frame = replayFrames[replay.index];
    showOutput(replayController.update(frame.observations, replay.startedAt + (frame.t - replay.origin)));
    // 阶段跟着回放控制器走：有手就是「正在追踪」，不能一直停在开头的「正在找手」
    phase = replayController.phase;
    replay.index++;
    }
    if (replay.index >= replayFrames.length) {
      log(`回放结束：${replayFrames.length} 帧`);
      stopReplay(false);
      return;
    }
    replay.raf = requestAnimationFrame(step);
  };
  replay.raf = requestAnimationFrame(step);
}

function stopReplay(clearFrames = true): void {
  if (replay) cancelAnimationFrame(replay.raf);
  const wasRunning = replay !== null;
  replay = null;
  replayController = null;
  if (clearFrames) {
    replayFrames = [];
    replayAspectValue = null;
  }
  if (mode === 'replay') {
    mode = 'idle';
    phase = 'off';
    latest = null;
    restorePlaceholder();
    if (wasRunning) log('回放已停止');
  }
  setButtons();
}

/* ---------------------------------------- 画面 ---------------------------------------- */

/** 画面按 object-fit: contain 摆在画框里时的实际矩形（画布像素坐标）。回放时按录制记下的宽高比 */
function containedRect(width: number, height: number): { x: number; y: number; w: number; h: number } {
  const aspect = frameAspect();
  const scale = Math.min(width / aspect, height);
  const w = aspect * scale;
  const h = scale;
  return { x: (width - w) / 2, y: (height - h) / 2, w, h };
}

function draw(): void {
  requestAnimationFrame(draw);
  if (!context) return;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const width = Math.round(frame.clientWidth * ratio);
  const height = Math.round(frame.clientHeight * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  if (width === 0 || height === 0) return;
  context.clearRect(0, 0, width, height);
  const rect = containedRect(width, height);

  if (mode === 'live') {
    // 视频由 <video> 元素自己显示（CSS 已镜像）；这里只画骨骼与标签，不再把视频重画一遍抢主线程
    if (video.readyState < 2) return;
  } else if (mode === 'replay') {
    // 没有画面：用带网格的底板，只看骨骼与指针
    context.fillStyle = '#050912';
    context.fillRect(rect.x, rect.y, rect.w, rect.h);
    context.strokeStyle = 'rgba(160,210,255,.10)';
    context.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      context.beginPath();
      context.moveTo(rect.x + (rect.w * i) / 4, rect.y);
      context.lineTo(rect.x + (rect.w * i) / 4, rect.y + rect.h);
      context.stroke();
    }
    for (let i = 1; i < 3; i++) {
      context.beginPath();
      context.moveTo(rect.x, rect.y + (rect.h * i) / 3);
      context.lineTo(rect.x + rect.w, rect.y + (rect.h * i) / 3);
      context.stroke();
    }
  } else {
    return;
  }

  // 输出的关键点已经是镜像坐标（x=0 在画面的左侧，与镜像预览一致），按 contain 矩形直接映射即可
  const point = (x: number, y: number): { x: number; y: number } => ({ x: rect.x + x * rect.w, y: rect.y + y * rect.h });

  /** 一只手的标签卡：第 0 只在左上角、第 1 只在右上角，引线连到手腕 */
  const drawTag = (index: number, target: { x: number; y: number }, lines: string[], color: string): void => {
    const fontSize = 12 * ratio;
    const lineHeight = 17 * ratio;
    const padding = 6 * ratio;
    const radius = 6 * ratio;
    context.font = `${fontSize}px ui-monospace, Consolas, monospace`;
    const boxWidth = Math.max(...lines.map((line) => context.measureText(line).width)) + padding * 2;
    const boxHeight = lineHeight * lines.length + padding * 2 - 4 * ratio;
    // 第 0 只在左上角；第 1 只在右上角，画面窄得并排放不下两张时改放到左下角（第一张的下方）
    const first = index === 0;
    const narrow = rect.w < boxWidth * 2 + 40 * ratio;
    const left = first || narrow;
    const top = first || !narrow;
    const x = left ? rect.x + 10 * ratio : rect.x + rect.w - 10 * ratio - boxWidth;
    const y = top ? rect.y + 10 * ratio : rect.y + rect.h - 10 * ratio - boxHeight;
    // 引线从标签朝向画面中间的一侧出发，画在底板之前（起点被底板盖住）
    context.strokeStyle = color;
    context.globalAlpha = 0.45;
    context.lineWidth = ratio;
    context.beginPath();
    context.moveTo(left ? x + boxWidth : x, y + boxHeight / 2);
    context.lineTo(target.x, target.y);
    context.stroke();
    context.globalAlpha = 0.55;
    context.fillStyle = 'rgba(4,8,18,.8)';
    context.beginPath();
    context.roundRect(x, y, boxWidth, boxHeight, radius);
    context.fill();
    context.stroke();
    context.globalAlpha = 1;
    context.textAlign = 'left';
    context.textBaseline = 'top';
    lines.forEach((line, row) => {
      context.fillStyle = row === 0 ? color : '#dcecff';
      context.fillText(line, x + padding, y + padding - 2 * ratio + row * lineHeight);
    });
  };
  latest?.hands.forEach((hand, index) => {
    if (!hand || hand.landmarks.length !== 21) return;
    const points = hand.landmarks.map((landmark) => point(landmark.x, landmark.y));
    context.lineCap = 'round';
    for (const [a, b, kind] of CONNECTIONS) {
      context.strokeStyle = COLOR[kind];
      context.lineWidth = (kind === 'palm' ? 2 : 1.6) * ratio;
      context.beginPath();
      context.moveTo(points[a].x, points[a].y);
      context.lineTo(points[b].x, points[b].y);
      context.stroke();
    }
    context.fillStyle = '#eaf4ff';
    for (const landmark of points) {
      context.beginPath();
      context.arc(landmark.x, landmark.y, 2 * ratio, 0, Math.PI * 2);
      context.fill();
    }
    // 指针 = 拇指尖与食指尖的中点；捏合时高亮
    const pointer = point(hand.x, hand.y);
    context.strokeStyle = hand.pinching ? '#ffd27a' : 'rgba(234,244,255,.85)';
    context.lineWidth = 1.6 * ratio;
    context.beginPath();
    context.arc(pointer.x, pointer.y, (hand.pinching ? 9 : 5) * ratio, 0, Math.PI * 2);
    context.stroke();
    const wrist = point(hand.landmarks[0].x, hand.landmarks[0].y);
    // 标签画在画面的固定角落（[0] 左上、[1] 右上），用引线连到手腕：贴着手画的话两只手靠近时文字会叠在一起
    drawTag(
      index,
      wrist,
      [
        `[${index}] ${HAND_ZH[hand.hand]} #${hand.id} · ${GESTURE_ZH[hand.gesture]}${hand.pinching ? ' · 捏合中' : ''}`,
        `张开 ${fixed(hand.openness)}  距离比 ${fixed(pinchRatioOf(hand))}  速度 ${fixed(hand.speed)}`,
      ],
      hand.pinching ? '#ffd27a' : '#7dffb0',
    );
  });

  // 主操作手的位置：十字
  if (latest?.pointer.active) {
    const pointer = point(latest.pointer.x, latest.pointer.y);
    context.strokeStyle = 'rgba(255,210,122,.6)';
    context.lineWidth = ratio;
    context.beginPath();
    context.moveTo(pointer.x - 14 * ratio, pointer.y);
    context.lineTo(pointer.x + 14 * ratio, pointer.y);
    context.moveTo(pointer.x, pointer.y - 14 * ratio);
    context.lineTo(pointer.x, pointer.y + 14 * ratio);
    context.stroke();
  }
}

/* ---------------------------------------- 调试句柄 ---------------------------------------- */

/** 现在摄像头 track 的真实状态。停止之后 srcObject 被清空，应为空数组 */
function currentTracks(): Array<{ kind: string; readyState: string; label: string; width?: number; height?: number; frameRate?: number }> {
  const stream = video.srcObject;
  if (!(stream instanceof MediaStream)) return [];
  return stream.getVideoTracks().map((track) => {
    const settings = track.getSettings();
    return { kind: track.kind, readyState: track.readyState, label: track.label, width: settings.width, height: settings.height, frameRate: settings.frameRate };
  });
}

/**
 * 摄像头实际出帧率（最近 1 秒，按「画面被提交的次数」数）。它与推理帧率是两回事：
 * 弱光下廉价摄像头会把曝光拉长、出帧掉到 15~20fps，这时推理再快也没用
 */
let presentedFrames = 0;
let videoFpsValue = 0;
let presentedMarkAt = 0;
let presentedMark = 0;
function countVideoFrames(): void {
  presentedFrames++;
  video.requestVideoFrameCallback(countVideoFrames);
}
if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(countVideoFrames);
function trackVideoFps(): void {
  const now = performance.now();
  if (now - presentedMarkAt >= 900) {
    videoFpsValue = presentedMarkAt ? ((presentedFrames - presentedMark) * 1000) / (now - presentedMarkAt) : 0;
    presentedMarkAt = now;
    presentedMark = presentedFrames;
  }
}

function snapshot(): Snapshot {
  const live = session;
  const hands = latest?.hands ?? [null, null];
  return {
    running: live?.running === true,
    busy,
    phase,
    camera: cameraStatus,
    cameraMessage,
    delegate: live?.delegate ?? null,
    requestedDelegate,
    fellBack: live?.fellBack ?? false,
    inferenceFps: live?.inferenceFps ?? 0,
    inferenceMs: live?.inferenceMs ?? 0,
    stride: live?.stride ?? 1,
    loadTimings: live?.loadTimings ?? null,
    videoSize: live?.videoSize ?? { width: 0, height: 0 },
    output: latest,
    pinchRatio: [pinchRatioOf(hands[0] ?? null), pinchRatioOf(hands[1] ?? null)],
    eventCounts: { ...eventCounts },
    blocked: blocked.slice(),
    recording: {
      active: recording !== null,
      frames: recordingFrames,
      durationMs: recording ? recordingDurationOf(recording) : 0,
    },
    lastRecording: lastRecording
      ? { frames: lastRecording.frames.length, durationMs: recordingDurationOf(lastRecording), fps: lastRecording.fps ?? 0 }
      : null,
    replay: { active: replay !== null, frame: replay?.index ?? 0, frames: replayFrames.length },
    tracks: currentTracks(),
    cameraDevice: camera.label,
    cameraWanted: cameraSelect.value,
    cameras: Array.from(cameraSelect.options)
      .filter((option) => option.value)
      .map((option) => ({ deviceId: option.value, label: option.textContent ?? '' })),
    inference: {
      warmupMs: live?.warmupMs ?? null,
      count: inferenceLog.length,
      slowestMs: Math.round(Math.max(0, ...inferenceLog.filter((item) => !item.warmup).map((item) => item.ms)) * 10) / 10,
      /** 最近的逐次记录（每个 landmarker 重新计数） */
      recent: inferenceLog.slice(-120),
      log: inferenceLog.slice(),
    },
    /** 摄像头实际出帧率（最近约 1 秒） */
    videoFps: Math.round(videoFpsValue * 10) / 10,
    phaseLog: phaseLog.slice(),
    lastRun: lastRun ? { ...lastRun, minInferenceMs: Number.isFinite(lastRun.minInferenceMs) ? lastRun.minInferenceMs : 0 } : null,
  };
}

window.__gesture = {
  snapshot,
  start,
  stop,
  switch: switchDelegate,
  recording: {
    start: startRecording,
    stop: () => stopRecording(false),
    json: recordingJson,
  },
  replay: {
    load: loadReplay,
    play: playReplay,
    stop: () => stopReplay(),
  },
};

/* ---------------------------------------- 事件绑定与启动 ---------------------------------------- */

startButton.addEventListener('click', () => void start());
stopButton.addEventListener('click', () => void stop());
switchButton.addEventListener('click', () => void switchDelegate(delegateSelect.value === 'CPU' ? 'CPU' : 'GPU'));
recordButton.addEventListener('click', () => (recording ? stopRecording(true) : startRecording()));
downloadButton.addEventListener('click', downloadRecording);
replayPlayButton.addEventListener('click', playReplay);
replayStopButton.addEventListener('click', () => stopReplay());
fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) loadReplay(await file.text());
});
$('sample').addEventListener('click', async () => {
  // 合成手生成的巡演（tests/gesture/replay.test.ts 的同一份 fixture）：没有摄像头也能看回放
  try {
    const response = await fetch(`${BASE}tests/gesture/fixtures/gesture-tour.json`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    loadReplay(await response.text());
    playReplay();
  } catch (error) {
    log(`内置示例载入失败（需要开发服务器能访问 tests/ 目录）：${error instanceof Error ? error.message : String(error)}`, 'bad');
  }
});

setButtons();
fitFrame();
renderPanels();
void refreshCameras();
requestAnimationFrame(draw);
setInterval(() => {
  fitFrame();
  trackRunStats();
  trackVideoFps();
  renderPanels();
}, 120);
window.addEventListener('resize', fitFrame);
log('联调页就绪：模型与 wasm 从本站加载，识别在本地浏览器完成');

if (params.get('auto') === '1') {
  log('auto=1：自动启动摄像头');
  void start();
}
