/**
 * 手势验收页（acceptance.html）：用真实摄像头跑 AcceptanceRunner。
 *
 * 这里的识别链路与主应用完全相同（CameraManager → HandTrackingSession → GestureController），
 * 只是输出不进场景，而是进验收器。页面同时给出运行环境信息（推理后端、帧率、耗时、
 * 被拦截的外部请求），并支持下载关键点录制，供离线回放测试使用。
 */

import './acceptance.css';
import { CameraManager } from './camera/CameraManager';
import { appendFrame, createRecording, recordingFps, type HandRecording } from './camera/HandRecording';
import { HandTrackingSession } from './camera/HandTrackingSession';
import { installNetworkGuard } from './camera/NetworkGuard';
import { CAMERA_STATUS_ZH } from './camera/types';
import { GESTURE_LABEL_ZH, type GestureOutput, type TrackerPhase } from './gesture/types';
import { AcceptanceRunner, type AcceptanceReport } from './tools/AcceptanceRunner';

/** 录制上限：约 3 分钟 @30Hz。超出后丢弃最早的帧，保留最近的片段 */
const RECORDING_LIMIT = 5400;

const PHASE_ZH: Record<TrackerPhase, string> = {
  off: '关闭',
  loading: '加载模型…',
  searching: '正在找手',
  tracking: '追踪中',
};

const CONNECTIONS: Array<[number, number]> = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4],
  [0, 5],
  [5, 6],
  [6, 7],
  [7, 8],
  [5, 9],
  [9, 10],
  [10, 11],
  [11, 12],
  [9, 13],
  [13, 14],
  [14, 15],
  [15, 16],
  [13, 17],
  [17, 18],
  [18, 19],
  [19, 20],
  [0, 17],
];

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`验收页缺少元素 #${id}`);
  return element as T;
};

/* ------------------------------------- 网络守卫 ------------------------------------- */

/** 被守卫拦下的外部请求（证据，写进报告） */
const blocked: string[] = [];
const originalInfo = console.info.bind(console);
console.info = (...args: unknown[]): void => {
  if (typeof args[0] === 'string' && args[0].includes('已拦截')) {
    blocked.push(String(args[1] ?? ''));
    renderChips();
  }
  originalInfo(...args);
};
// 必须先于任何可能出网的代码安装
installNetworkGuard();

/* ------------------------------------- 元素与状态 ------------------------------------- */

const video = $<HTMLVideoElement>('camera');
const overlay = $<HTMLCanvasElement>('overlay');
const ctx = overlay.getContext('2d');
const preview = $('preview');
const previewEmpty = $('preview-empty');
const promptBox = $('prompt-box');
const promptStep = $('prompt-step');
const promptText = $('prompt-text');
const promptBar = $('prompt-bar');
const promptGuide = $('prompt-guide');
const promptLive = $('prompt-live');
const gestureList = $('gesture-list');
const reportBox = $('report');
const verdictBox = $('verdict');
const reportTable = $('report-table');
const repetitionsSelect = $<HTMLSelectElement>('repetitions');

const btnStartCamera = $<HTMLButtonElement>('btn-start-camera');
const btnStopCamera = $<HTMLButtonElement>('btn-stop-camera');
const btnRun = $<HTMLButtonElement>('btn-run');
const btnSkip = $<HTMLButtonElement>('btn-skip');
const btnAbort = $<HTMLButtonElement>('btn-abort');
const btnCopy = $<HTMLButtonElement>('btn-copy');
const btnDownload = $<HTMLButtonElement>('btn-download');
const btnRecording = $<HTMLButtonElement>('btn-recording');

const camera = new CameraManager(video);
let session: HandTrackingSession | null = null;
let starting = false;
let runner: AcceptanceRunner | null = null;
let report: AcceptanceReport | null = null;
let recording: HandRecording | null = null;
let lastOutput: GestureOutput | null = null;
let cameraLabel = '';

/* ------------------------------------- 手势列表 ------------------------------------- */

interface ItemRefs {
  root: HTMLElement;
  rate: HTMLElement;
  bar: HTMLElement;
}

const itemRefs = new Map<string, ItemRefs>();

function buildGestureList(specs: readonly { id: string; title: string; guide: string }[]): void {
  gestureList.innerHTML = '';
  itemRefs.clear();
  for (const spec of specs) {
    const root = document.createElement('li');
    root.className = 'acc-item';
    root.dataset.testid = `acc-item-${spec.id}`;
    const title = document.createElement('div');
    title.className = 'acc-item-title';
    const name = document.createElement('b');
    name.textContent = spec.title;
    const rate = document.createElement('span');
    rate.className = 'acc-item-rate';
    rate.textContent = '—';
    title.append(name, rate);
    const bar = document.createElement('div');
    bar.className = 'acc-item-bar';
    const fill = document.createElement('i');
    bar.append(fill);
    const guide = document.createElement('div');
    guide.className = 'acc-item-guide';
    guide.textContent = spec.guide;
    root.append(title, bar, guide);
    gestureList.append(root);
    itemRefs.set(spec.id, { root, rate, bar: fill });
  }
}

/* ------------------------------------- 渲染 ------------------------------------- */

function renderChips(): void {
  const cameraChip = $('chip-camera');
  const trackerChip = $('chip-tracker');
  const inferChip = $('chip-infer');
  const guardChip = $('chip-guard');
  const status = camera.status;
  cameraChip.textContent = CAMERA_STATUS_ZH[status];
  cameraChip.className = `chip${status === 'streaming' ? ' is-on' : status === 'denied' || status === 'error' || status === 'unavailable' ? ' is-warn' : ''}`;
  trackerChip.textContent = `识别器：${session ? PHASE_ZH[session.controller.phase === 'off' ? 'searching' : session.controller.phase] : '关闭'}`;
  trackerChip.className = `chip${session ? ' is-on' : ''}`;
  inferChip.textContent = session
    ? `${session.delegate}${session.fellBack ? '（已回退）' : ''} · ${session.inferenceFps.toFixed(1)} 帧/秒 · ${session.inferenceMs.toFixed(1)} ms${session.stride > 1 ? ` · 隔 ${session.stride} 帧` : ''}`
    : '—';
  guardChip.textContent = `已拦截外部请求：${blocked.length}`;
  guardChip.className = `chip${blocked.length > 0 ? ' is-warn' : ''}`;
}

function renderList(): void {
  if (!runner) return;
  for (const spec of runner.specs) {
    const refs = itemRefs.get(spec.id);
    if (!refs) continue;
    const trials = runner.records.filter((record) => record.gesture === spec.id);
    const success = trials.filter((record) => record.success).length;
    refs.rate.textContent = trials.length ? `${success}/${trials.length} · ${Math.round((success / trials.length) * 100)}%` : '—';
    const rate = trials.length ? success / trials.length : 1;
    refs.rate.className = `acc-item-rate${trials.length ? (rate >= runner.threshold ? ' is-ok' : ' is-bad') : ''}`;
    refs.bar.style.width = `${(trials.length / runner.repetitions) * 100}%`;
    refs.bar.className = trials.length && rate < runner.threshold ? 'is-bad' : '';
    refs.root.classList.toggle('is-current', runner.spec?.id === spec.id && runner.phase !== 'done' && runner.phase !== 'idle');
  }
}

function renderPrompt(): void {
  const phase = runner?.phase ?? 'idle';
  const spec = runner?.spec ?? null;
  promptText.className = 'prompt-text';
  promptBar.style.transform = 'scaleX(1)';
  switch (phase) {
    case 'ready': {
      promptStep.textContent = `第 ${runner!.specs.indexOf(spec!) + 1}/${runner!.specs.length} 项 · 第 ${runner!.trialNumber}/${runner!.repetitions} 次 · ${runner!.isReadyHeld ? '保持起始状态…' : '摆好起始状态'}`;
      promptText.textContent = spec!.readyPrompt;
      promptGuide.textContent = spec!.guide;
      break;
    }
    case 'action': {
      promptStep.textContent = '请做动作';
      promptText.textContent = runner!.prompt;
      promptText.classList.add('is-action');
      promptBar.style.transform = `scaleX(${runner!.remaining.toFixed(3)})`;
      break;
    }
    case 'rest': {
      promptStep.textContent = '完成';
      promptText.textContent = '休息一下…';
      const last = runner!.records.at(-1);
      if (last?.success) {
        promptText.classList.add('is-ok');
        promptText.textContent = `成功 · ${Math.round(last.latencyMs ?? 0)} ms`;
      } else if (last) {
        promptText.textContent = last.reason === 'broken' ? '中途断开（记为未成功）' : '超时未识别（记为未成功）';
      }
      break;
    }
    case 'done': {
      promptStep.textContent = '验收结束';
      promptText.textContent = report?.passed ? '通过' : report?.complete ? '未通过' : '未完成';
      if (report?.passed) promptText.classList.add('is-ok');
      break;
    }
    default: {
      promptStep.textContent = '准备';
      promptText.textContent = session ? '可以先自由练习，准备好了点「开始验收」。' : '先点「启动摄像头」，等识别器就绪后再点「开始验收」。';
      promptGuide.textContent = '开启摄像头后这里会实时显示识别到的手势。';
    }
  }
  promptBox.dataset.phase = phase;
}

function renderLive(): void {
  const out = lastOutput;
  if (!out || out.handCount === 0) {
    promptLive.textContent = '识别：没有检测到手 · 把手举到镜头前';
    return;
  }
  const parts: string[] = [];
  for (const hand of out.hands) {
    if (!hand) continue;
    parts.push(`${hand.hand === 'Left' ? '左手' : '右手'}：${GESTURE_LABEL_ZH[hand.gesture]} · 张开度 ${hand.openness.toFixed(2)} · 捏合 ${hand.pinch.toFixed(2)}${hand.pinching ? '（捏合中）' : ''}`);
  }
  if (out.nav.active) parts.push('场景旋转：响应中');
  if (out.pinchZoom.active) parts.push(`双手缩放 ×${out.pinchZoom.scale.toFixed(2)}`);
  parts.push(`粒子扩散目标 ${out.morphTarget === null ? '—' : out.morphTarget.toFixed(2)}`);
  promptLive.textContent = `识别：${parts.join(' ｜ ')}`;
}

function renderButtons(): void {
  const running = runner !== null && runner.phase !== 'idle' && runner.phase !== 'done';
  btnStartCamera.disabled = session !== null || starting;
  btnStopCamera.disabled = session === null && !starting;
  btnRun.disabled = session === null || running;
  btnSkip.disabled = !running;
  btnAbort.disabled = !running;
  btnRecording.disabled = !recording || recording.frames.length === 0;
  btnRecording.textContent = recording?.frames.length ? `下载关键点录制（${recording.frames.length} 帧，供回放测试）` : '下载关键点录制（供回放测试）';
}

function render(): void {
  renderChips();
  renderList();
  renderPrompt();
  renderLive();
  renderButtons();
}

function renderReport(): void {
  const current = report;
  if (!current) return;
  reportBox.hidden = false;
  const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
  if (!current.complete) {
    verdictBox.textContent = `未完成：已做 ${current.total}/${runner!.totalCount} 次尝试（有跳过或被终止），不能据此判定通过。`;
    verdictBox.className = 'verdict is-fail';
  } else {
    const failing = current.gestures.filter((gesture) => gesture.rate < current.threshold);
    verdictBox.textContent =
      failing.length === 0
        ? `通过：${current.gestures.length} 项手势各 ${current.repetitions} 次，总成功率 ${percent(current.rate)}（每项均不低于 ${percent(current.threshold)}）。`
        : `未通过：总成功率 ${percent(current.rate)}，未达 ${percent(current.threshold)} 的项：${failing.map((gesture) => `${gesture.title}（${percent(gesture.rate)}）`).join('、')}。`;
    verdictBox.className = `verdict ${current.passed ? 'is-pass' : 'is-fail'}`;
  }
  const ms = (value: number | null): string => (value === null ? '—' : `${Math.round(value)} ms`);
  const head = `<thead><tr><th>手势</th><th>成功 / 总数</th><th>成功率</th><th>平均延迟</th><th>中位延迟</th><th>超时</th><th>中断</th><th>丢手帧</th></tr></thead>`;
  const rows = current.gestures
    .map(
      (gesture) =>
        `<tr><td>${gesture.title}</td><td>${gesture.success} / ${gesture.total}</td><td>${percent(gesture.rate)}</td><td>${ms(gesture.avgLatencyMs)}</td><td>${ms(gesture.medianLatencyMs)}</td><td>${gesture.timeouts}</td><td>${gesture.broken}</td><td>${gesture.lostFrames}</td></tr>`,
    )
    .join('');
  reportTable.innerHTML = head + `<tbody>${rows}</tbody>`;
}

/* ------------------------------------- 预览绘制 ------------------------------------- */

function syncPreviewSize(): void {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (width > 0 && height > 0) {
    preview.style.aspectRatio = `${width} / ${height}`;
    if (overlay.width !== width || overlay.height !== height) {
      overlay.width = width;
      overlay.height = height;
    }
  }
}

function drawOverlay(output: GestureOutput): void {
  if (!ctx) return;
  syncPreviewSize();
  const width = overlay.width;
  const height = overlay.height;
  ctx.clearRect(0, 0, width, height);
  for (const hand of output.hands) {
    if (!hand) continue;
    const color = hand.pinching ? '#ffd27a' : hand.gesture === 'fist' ? '#c9a7ff' : '#8fd3ff';
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = Math.max(2, width / 320);
    ctx.beginPath();
    for (const [a, b] of CONNECTIONS) {
      ctx.moveTo(hand.landmarks[a].x * width, hand.landmarks[a].y * height);
      ctx.lineTo(hand.landmarks[b].x * width, hand.landmarks[b].y * height);
    }
    ctx.stroke();
    const radius = Math.max(2.5, width / 260);
    for (const point of hand.landmarks) {
      ctx.beginPath();
      ctx.arc(point.x * width, point.y * height, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    // 指针：拇指尖与食指尖中点
    ctx.lineWidth = Math.max(2, width / 240);
    ctx.beginPath();
    ctx.arc(hand.x * width, hand.y * height, Math.max(9, width / 70), 0, Math.PI * 2);
    ctx.stroke();
    ctx.font = `${Math.max(14, Math.round(width / 36))}px system-ui, sans-serif`;
    ctx.fillText(`${hand.hand === 'Left' ? '左' : '右'}手 · ${GESTURE_LABEL_ZH[hand.gesture]}`, hand.landmarks[0].x * width + 14, hand.landmarks[0].y * height + 6);
  }
}

/* ------------------------------------- 摄像头与识别 ------------------------------------- */

/** 一次识别输出进入页面：画预览、喂验收器、刷新界面 */
function ingest(output: GestureOutput, now: number): void {
  lastOutput = output;
  drawOverlay(output);
  if (runner && runner.phase !== 'idle' && runner.phase !== 'done') runner.update(output, now);
  render();
}

const onOutput = (output: GestureOutput): void => ingest(output, performance.now());
const onPhase = (): void => renderChips();

async function startCamera(): Promise<void> {
  if (session || starting) return;
  starting = true;
  render();
  try {
    await camera.start();
    const base = import.meta.env.BASE_URL;
    const created = await HandTrackingSession.start({
      video,
      wasmBaseUrl: `${base}mediapipe/wasm`,
      modelUrl: `${base}models/hand_landmarker.task`,
      onOutput,
      onPhase,
      onError: (error) => console.error('[手势识别]', error),
      onObservations: (observations, timestampMs) => {
        if (!recording) return;
        appendFrame(recording, timestampMs, observations);
        if (recording.frames.length > RECORDING_LIMIT) recording.frames.shift();
      },
    });
    session = created;
    const stream = video.srcObject instanceof MediaStream ? video.srcObject : null;
    cameraLabel = stream?.getVideoTracks()[0]?.label ?? '';
    recording = createRecording({ source: 'camera' });
    previewEmpty.hidden = true;
    syncPreviewSize();
  } catch (error) {
    console.error('[摄像头]', error);
    camera.stop();
    promptText.textContent = error instanceof Error ? `启动失败：${error.message}` : '启动失败，请重试。';
  } finally {
    starting = false;
    render();
  }
}

async function stopCamera(): Promise<void> {
  const current = session;
  session = null;
  runner?.abort();
  camera.stop();
  previewEmpty.hidden = false;
  lastOutput = null;
  if (ctx) ctx.clearRect(0, 0, overlay.width, overlay.height);
  render();
  await current?.stop();
  render();
}

camera.onStatus(() => render());

/* ------------------------------------- 验收流程 ------------------------------------- */

/** 新开一轮验收。界面上要求识别器已就绪；自动化验证可以通过调试接口在没开摄像头时启动 */
function beginRun(repetitions: number): void {
  if (runner && runner.phase !== 'idle' && runner.phase !== 'done') runner.abort();
  report = null;
  reportBox.hidden = true;
  const next = new AcceptanceRunner(undefined, repetitions);
  runner = next;
  next.onChange = () => {
    render();
    // 结束时生成一次报告（abort / skip 之后同样如此，报告会如实标注「未完成」）
    if (next.phase === 'done' && !report) finishRun(next);
  };
  next.start();
  render();
}

function finishRun(finished: AcceptanceRunner): void {
  const size = session?.videoSize ?? { width: video.videoWidth, height: video.videoHeight };
  report = finished.report({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    camera: cameraLabel || undefined,
    video: size.width > 0 ? size : undefined,
    delegate: session?.delegate ?? 'off',
    fellBack: session?.fellBack ?? false,
    inferenceFps: session ? Number(session.inferenceFps.toFixed(1)) : 0,
    inferenceMs: session ? Number(session.inferenceMs.toFixed(1)) : 0,
    stride: session?.stride ?? 0,
    loadTimings: session?.loadTimings ?? undefined,
    blockedRequests: [...blocked],
  });
  renderReport();
  render();
}

/* ------------------------------------- 导出 ------------------------------------- */

const stamp = (): string => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');

function download(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------------------------- 事件 ------------------------------------- */

btnStartCamera.addEventListener('click', () => void startCamera());
btnStopCamera.addEventListener('click', () => void stopCamera());
btnRun.addEventListener('click', () => {
  if (session) beginRun(Number(repetitionsSelect.value) || 20);
});
btnSkip.addEventListener('click', () => runner?.skipGesture());
btnAbort.addEventListener('click', () => runner?.abort());
btnCopy.addEventListener('click', async () => {
  if (!report) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    btnCopy.textContent = '已复制';
  } catch {
    btnCopy.textContent = '复制失败，请用下载';
  }
  setTimeout(() => (btnCopy.textContent = '复制报告 JSON'), 1500);
});
btnDownload.addEventListener('click', () => report && download(`gesture-report-${stamp()}.json`, report));
btnRecording.addEventListener('click', () => {
  if (!recording) return;
  const size = session?.videoSize ?? { width: video.videoWidth, height: video.videoHeight };
  download(`hand-recording-${stamp()}.json`, {
    ...recording,
    aspect: size.width > 0 && size.height > 0 ? size.width / size.height : recording.aspect,
    fps: Number(recordingFps(recording).toFixed(1)),
  });
});

/* ------------------------------------- 启动 ------------------------------------- */

buildGestureList(new AcceptanceRunner().specs);
render();
// 页面已经可用：撤掉「正在加载」的说明（acceptance.html 里的 #boot）
document.getElementById('boot')?.remove();

/**
 * 自动化验证用：页面内的验收流程可以被脚本化的合成手驱动。
 * feed() 送进来的输出与真实摄像头走同一条路径（ingest），at 用于控制验收器的时钟。
 */
(Object as unknown as { assign: (target: object, source: object) => object }).assign(window, {
  __acceptance: {
    startRun: (repetitions: number): void => beginRun(repetitions),
    feed: (output: GestureOutput, at?: number): void => ingest({ ...output, events: [...output.events] }, at ?? performance.now()),
    state: () => ({
      phase: runner?.phase ?? 'idle',
      spec: runner?.spec?.id ?? null,
      prompt: runner?.prompt ?? '',
      done: runner?.doneCount ?? 0,
      blocked: [...blocked],
      report,
    }),
  },
});
