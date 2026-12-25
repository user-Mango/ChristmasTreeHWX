// 手势流畅度测量。不依赖真实摄像头：把一张单手照片沿水平方向来回移动，画到 canvas 上再用 captureStream 变成视频流，
// 之后走与真实摄像头完全相同的路径（取流 → 推理 → 手势状态机 → 场景）。统计三件事：
//   渲染  requestAnimationFrame 帧间隔的分布：帧率、p95 / p99、超过中位数 1.5 倍与 2 倍的帧（人眼看到的「卡一下」）
//   推理  每秒推理次数、单次推理耗时
//   控制  手在移动时，场景角度是不是每个渲染帧都在变（而不是每次推理跳一格）、帧间步长是否均匀、从手移动到场景跟着转的延迟
//
//   node scripts/perf-camera.mjs <baseUrl> [--camera-fps 30] [--seconds 10] [--tier high] [--hand fist] [--out result.json]
//
// --camera-fps 模拟摄像头的出帧率（光线不足时真实摄像头可能只有 15 帧/秒甚至更低）。
// --hand 是 tests/fixtures/real-hands/ 里的单手照片名，不带扩展名。
// --require-quiet 测量前先看显卡有没有被别的程序占着（Windows）：占了就跳过这次测量（退出码 3），留着重试。
// 延迟的算法：手的水平位置是已知的正弦，场景角度也应当是同频率的正弦；对角度做最小二乘拟合，由相位差算出延迟。
// 这个数包含模拟摄像头本身的一两帧，所以只在同一台机器上横向比较（改之前 / 改之后）有意义。
//
// 结果里的 load：测量前后显卡 3D 引擎的占用率。别的程序（浏览器里另一个 3D 页面、游戏、视频会议）把显卡占到
// 九成以上时，这里测到的数字完全不能用：推理会从十几毫秒变成几百毫秒。所以每次测量都把它记下来，
// contended = true 的那次不作数。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const args = process.argv.slice(2);
const valueFlags = new Set(['--camera-fps', '--seconds', '--tier', '--hand', '--out']);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && valueFlags.has(args[i - 1])));
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const base = positional[0];
if (!base) {
  console.error('usage: node scripts/perf-camera.mjs <baseUrl> [--camera-fps 30] [--seconds 10] [--tier high] [--hand fist] [--out result.json]');
  process.exit(1);
}
const cameraFps = Number(flag('--camera-fps', '30'));
const seconds = Number(flag('--seconds', '10'));
const tier = flag('--tier', 'high');
const hand = flag('--hand', 'fist');
const out = flag('--out', '');
// --delegate CPU：启动后手动切到 CPU 推理（默认 GPU）
const delegate = flag('--delegate', '');
// --pause-render：测量前停掉渲染循环（只为分离「推理本身有多慢」与「和渲染抢资源有多慢」）
const pauseRender = args.includes('--pause-render');
// --renderfps N：摄像头开着时的渲染帧率上限（应用的 ?renderfps= 参数，0 = 不限）
const renderfps = flag('--renderfps', '');
// --tracker inline：强制在主线程推理（应用的 ?tracker=inline）。同一台机器上跑两遍，就能看出后台线程到底值多少
const trackerMode = flag('--tracker', '');
const extraQuery =
  (renderfps === '' ? '' : `&renderfps=${Number(renderfps)}`) + (trackerMode === '' ? '' : `&tracker=${trackerMode}`);
const requireQuiet = args.includes('--require-quiet');

/** 显卡 3D 引擎的最高占用率（百分比，1 秒采样）。只在 Windows 上有；读不到时为 null */
function readGpu3d() {
  if (process.platform !== 'win32') return null;
  try {
    const script =
      "$g = Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage' -SampleInterval 1 -MaxSamples 1 -ErrorAction SilentlyContinue; " +
      "$m = ($g.CounterSamples | Measure-Object CookedValue -Maximum).Maximum; if ($null -eq $m) { $m = 0 }; Write-Output ('{0:N1}' -f $m)";
    const text = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
    });
    const value = Number(text.trim().replace(',', '.'));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** 占用率到了这个数就认为显卡被别的程序占着，测出来的数字不能用 */
const BUSY_GPU_PERCENT = 30;
const gpu3dBefore = readGpu3d();
if (requireQuiet && gpu3dBefore !== null && gpu3dBefore >= BUSY_GPU_PERCENT) {
  console.log(JSON.stringify({ skipped: true, reason: 'gpu busy', gpu3d: gpu3dBefore }));
  process.exit(3);
}

/**
 * 测量期间每秒记一次显卡 3D 引擎的总占用率（这时包含被测页面自己）。别的程序的占用可能是阵发的：
 * 测量前后各看一眼会漏掉，所以整段都记下来。
 */
function startGpuSampler() {
  if (process.platform !== 'win32') return null;
  const script =
    "while ($true) { " +
    "$g = Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage' -ErrorAction SilentlyContinue; " +
    "$m = ($g.CounterSamples | Measure-Object CookedValue -Maximum).Maximum; if ($null -eq $m) { $m = 0 }; " +
    "Write-Output ('{0:N1}' -f $m); Start-Sleep -Milliseconds 200 }";
  const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const samples = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const value = Number(line.trim().replace(',', '.'));
      if (Number.isFinite(value)) samples.push(value);
    }
  });
  return {
    samples,
    stop: () => {
      child.kill();
      return samples.slice();
    },
  };
}

const root = fileURLToPath(new URL('..', import.meta.url));
const image = readFileSync(join(root, 'tests', 'fixtures', 'real-hands', `${hand}.jpg`)).toString('base64');
const dataUrl = `data:image/jpeg;base64,${image}`;

// 手的水平位移：幅度 110 px、周期 2.5 秒的正弦
const amplitude = 110;
const frequency = 0.4;

const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--ignore-gpu-blocklist', '--enable-gpu', '--autoplay-policy=no-user-gesture-required'],
});
const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, permissions: ['camera'] });
await context.addInitScript(
  ({ src, fps, amplitude: amp, frequency: freq }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const context = canvas.getContext('2d');
    const image = new Image();
    image.src = src;
    const start = performance.now();
    const offsetAt = (t) => amp * Math.sin((2 * Math.PI * freq * (t - start)) / 1000);
    window.__fakeCam = { start, offsetAt };
    const draw = () => {
      const offset = offsetAt(performance.now());
      context.fillStyle = '#101418';
      context.fillRect(0, 0, 640, 480);
      if (image.complete && image.naturalWidth > 0) {
        // 照片放大一些，移动时边上不会露出底色
        const scale = Math.max((640 + 2 * amp + 20) / image.naturalWidth, 480 / image.naturalHeight);
        const w = image.naturalWidth * scale;
        const h = image.naturalHeight * scale;
        context.drawImage(image, (640 - w) / 2 + offset, (480 - h) / 2, w, h);
      }
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const stream = canvas.captureStream(fps);
      window.setInterval(draw, 1000 / fps);
      draw();
      return stream;
    };
  },
  { src: dataUrl, fps: cameraFps, amplitude, frequency },
);

const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error)));
await page.goto(`${base}/?skipIntro&q=${tier}${extraQuery}`);
await page.waitForFunction(() => Boolean(window.__aurora), null, { timeout: 30000 });
await page.getByTestId('btn-guide-start').click({ timeout: 10000 });
await page.getByRole('button', { name: '启动摄像头' }).click();
await page.waitForFunction(() => window.__aurora.snapshot().tracker === 'tracking', null, { timeout: 90000 });
if (delegate) {
  await page.evaluate(async (value) => {
    await window.__aurora.app.session.switchDelegate(value);
  }, delegate);
  await page.waitForFunction(() => window.__aurora.snapshot().tracker === 'tracking', null, { timeout: 90000 });
}
await page.waitForTimeout(3500);
if (pauseRender) {
  await page.evaluate(() => window.__aurora.app.loop.stop());
  await page.waitForTimeout(1500);
}

const gpuSampler = startGpuSampler();
const raw = await page.evaluate(
  (duration) =>
    new Promise((resolve) => {
      const app = window.__aurora.app;
      const session = app.session;
      const rig = app.sm.rig;
      const video = session.video ?? document.querySelector('video');

      // 摄像头视频元素实际出帧数
      let cameraFrames = 0;
      const onVideoFrame = () => {
        cameraFrames++;
        if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(onVideoFrame);
      };
      if (video && typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(onVideoFrame);

      // 每次推理的耗时与每次手势输出的时刻
      const inferenceMs = [];
      const outputTimes = [];
      const options = session.options;
      const originalInference = options && options.onInference;
      if (options) {
        options.onInference = (info) => {
          inferenceMs.push(info.elapsedMs);
          if (originalInference) originalInference(info);
        };
      }
      const controller = session.controller;
      const originalUpdate = controller.update;
      controller.update = function patched(observations, now) {
        outputTimes.push(performance.now());
        return originalUpdate.call(controller, observations, now);
      };

      // 场景真正被渲染了多少次（应用可能主动限制渲染帧率；requestAnimationFrame 的次数不等于它）
      const scene = app.sm;
      const originalRender = scene.render;
      let renders = 0;
      scene.render = function counted(...args) {
        renders++;
        return originalRender.apply(scene, args);
      };

      const frames = [];
      const samples = [];
      const start = performance.now();
      const tick = (t) => {
        frames.push(t);
        const latest = app.latest;
        samples.push({
          t,
          theta: rig.theta,
          nav: Boolean(latest && latest.nav.active),
          // 到这一拍为止场景渲染了多少次（应用限制渲染帧率时，不是每一拍都渲染）
          renders,
          // 手势延迟回放当前的延迟（秒）
          delay: typeof rig.gestureDelay === 'number' ? rig.gestureDelay : null,
        });
        if (performance.now() - start < duration) {
          requestAnimationFrame(tick);
          return;
        }
        controller.update = originalUpdate;
        scene.render = originalRender;
        resolve({
          start,
          end: performance.now(),
          frames,
          samples,
          inferenceMs,
          outputTimes,
          cameraFrames,
          renders,
          vsyncMs: app.loop.vsyncMs,
          camStart: window.__fakeCam.start,
          state: window.__aurora.snapshot(),
          sessionInfo: {
            stride: session.stride,
            threaded: session.threaded,
            cadence: typeof session.cadence === 'number' ? session.cadence : null,
            renderCap: app.loop.maxFps,
            warmupMs: session.warmupMs,
            loadTimings: session.loadTimings,
            // Worker 后端：每一步的耗时分解
            latencies: session.backend && session.backend.latencies ? session.backend.latencies.slice(-90) : null,
          },
        });
      };
      requestAnimationFrame(tick);
    }),
  seconds * 1000,
);

const gpu3dDuring = gpuSampler ? gpuSampler.stop() : [];
await browser.close();
// 自己的浏览器已经关掉：这时候读到的占用率是别的程序的
const gpu3dAfter = readGpu3d();

// ---------- 统计 ----------
const sortedValues = (values) => [...values].sort((a, b) => a - b);
const quantile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null);
const round = (value, digits = 1) => (value === null || value === undefined ? null : Number(value.toFixed(digits)));

const { samples, frames } = raw;
const intervals = [];
for (let i = 1; i < frames.length; i++) intervals.push(frames[i] - frames[i - 1]);
const sortedIntervals = sortedValues(intervals);
const median = quantile(sortedIntervals, 0.5);
const elapsed = (raw.end - raw.start) / 1000;

const render = {
  fps: round((frames.length - 1) / elapsed),
  medianMs: round(median, 2),
  p95Ms: round(quantile(sortedIntervals, 0.95), 2),
  p99Ms: round(quantile(sortedIntervals, 0.99), 2),
  maxMs: round(sortedIntervals.at(-1), 2),
  over1_5xMedianPct: round((100 * intervals.filter((x) => x > median * 1.5).length) / intervals.length),
  over2xMedianPct: round((100 * intervals.filter((x) => x > median * 2).length) / intervals.length),
  over25MsPct: round((100 * intervals.filter((x) => x > 25).length) / intervals.length),
  // 场景实际渲染帧率（上面的帧间隔统计的是 requestAnimationFrame，即主线程的响应节奏）
  sceneFps: round(raw.renders / elapsed),
  vsyncMs: round(raw.vsyncMs, 2),
};

const sortedInference = sortedValues(raw.inferenceMs);
const inference = {
  perSecond: round(raw.inferenceMs.length / elapsed),
  medianMs: round(quantile(sortedInference, 0.5)),
  p95Ms: round(quantile(sortedInference, 0.95)),
  maxMs: round(sortedInference.at(-1)),
  delegate: raw.state.delegate,
  stride: raw.sessionInfo.stride,
  threaded: raw.sessionInfo.threaded === undefined ? null : raw.sessionInfo.threaded,
  warmupMs: round(raw.sessionInfo.warmupMs, 0),
};

// Worker 后端的耗时分解：取一帧画面 / Worker 里推理本身 / 其余（线程间往返 + 主线程忙完才处理消息）
const breakdown = {};
if (Array.isArray(raw.sessionInfo.latencies) && raw.sessionInfo.latencies.length > 10) {
  const columns = {
    bitmapMs: raw.sessionInfo.latencies.map((entry) => entry.bitmapMs),
    engineMs: raw.sessionInfo.latencies.map((entry) => entry.engineMs),
    totalMs: raw.sessionInfo.latencies.map((entry) => entry.totalMs),
    otherMs: raw.sessionInfo.latencies.map((entry) => entry.totalMs - entry.bitmapMs - entry.engineMs),
  };
  for (const [name, values] of Object.entries(columns)) {
    const sortedColumn = sortedValues(values);
    breakdown[name] = { median: round(quantile(sortedColumn, 0.5)), p95: round(quantile(sortedColumn, 0.95)) };
  }
}
inference.breakdown = breakdown;

// 控制：只在「场景真的渲染了」的帧上统计（跳过的帧角度本来就不变），而且只要 nav 生效、
// 手确实在动（正弦的速度大于峰值的 25%）的那些帧
const steps = [];
const moving = [];
let renderedFrames = 0;
let navFrames = 0;
let movingFrames = 0;
let movingZero = 0;
const omega = 2 * Math.PI * frequency;
for (let i = 1; i < samples.length; i++) {
  const a = samples[i - 1];
  const b = samples[i];
  if (!(b.renders > a.renders)) continue;
  renderedFrames++;
  if (!b.nav) continue;
  navFrames++;
  const speed = Math.abs(Math.cos((omega * (b.t - raw.camStart)) / 1000));
  if (speed < 0.25) continue;
  const step = b.theta - a.theta;
  movingFrames++;
  if (Math.abs(step) < 1e-6) movingZero++;
  else {
    steps.push(Math.abs(step) * (180 / Math.PI));
    moving.push({ t: (b.t - raw.camStart) / 1000, theta: b.theta });
  }
}

const control = {
  navActivePct: renderedFrames ? round((100 * navFrames) / renderedFrames) : null,
  // 手在动的渲染帧里，场景角度发生变化的占多少：接近 100% 表示每个渲染帧都在连续转动
  motionCoveragePct: movingFrames ? round((100 * (movingFrames - movingZero)) / movingFrames) : null,
  // 每秒有多少个渲染帧的角度变了（理想情况等于场景渲染帧率）
  updateHz: movingFrames ? round(((movingFrames - movingZero) * renderedFrames) / (movingFrames * elapsed)) : null,
  // 延迟回放用的延迟（毫秒，中位数）：手势到画面的延迟里由它决定的那一部分
  replayDelayMs: (() => {
    const delays = sortedValues(samples.map((sample) => sample.delay).filter((value) => typeof value === 'number'));
    return delays.length ? round(quantile(delays, 0.5) * 1000, 0) : null;
  })(),
  cadence: raw.sessionInfo.cadence ?? null,
};
{
  const sortedSteps = sortedValues(steps);
  const mean = steps.length ? steps.reduce((x, y) => x + y, 0) / steps.length : 0;
  const variance = steps.length ? steps.reduce((x, y) => x + (y - mean) ** 2, 0) / steps.length : 0;
  control.stepDeg = {
    mean: round(mean, 4),
    p95: round(quantile(sortedSteps, 0.95), 4),
    max: round(sortedSteps.at(-1), 4),
    // 变异系数：步长的标准差 / 平均值，越小越均匀
    cv: mean ? round(Math.sqrt(variance) / mean, 2) : null,
  };
}

// 延迟：theta(t) ≈ a·sin(ω(t − lag)) + c₀ + c₁·t 的最小二乘
if (moving.length > 60) {
  const m = Array.from({ length: 4 }, () => new Array(5).fill(0));
  for (const point of moving) {
    const row = [Math.sin(omega * point.t), Math.cos(omega * point.t), 1, point.t];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) m[r][c] += row[r] * row[c];
      m[r][4] += row[r] * point.theta;
    }
  }
  for (let col = 0; col < 4; col++) {
    let pivot = col;
    for (let r = col + 1; r < 4; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    if (Math.abs(m[col][col]) < 1e-12) continue;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const factor = m[r][col] / m[col][col];
      for (let c = col; c < 5; c++) m[r][c] -= factor * m[col][c];
    }
  }
  const x = m.map((row, r) => (Math.abs(row[r]) > 1e-12 ? row[4] / row[r] : 0));
  const [s, c, c0, c1] = x;
  let lag = Math.atan2(-c, s) / omega;
  const period = 1 / frequency;
  // 增益为负时拟合出的相位会差半个周期；真实的延迟远小于四分之一个周期
  if (lag > period / 4) lag -= period / 2;
  if (lag < -period / 4) lag += period / 2;
  let residual = 0;
  let total = 0;
  const meanTheta = moving.reduce((sum, point) => sum + point.theta, 0) / moving.length;
  for (const point of moving) {
    const fitted = s * Math.sin(omega * point.t) + c * Math.cos(omega * point.t) + c0 + c1 * point.t;
    residual += (point.theta - fitted) ** 2;
    total += (point.theta - meanTheta) ** 2;
  }
  control.lagMs = round(lag * 1000, 0);
  control.fitAmplitudeDeg = round(Math.hypot(s, c) * (180 / Math.PI), 2);
  // 拟合优度：角度有多像一个干净的正弦。一格一格跳、或者中途停顿都会让它明显低于 1
  control.fitR2 = total > 0 ? round(1 - residual / total, 3) : null;
}

const gpu3dDuringMax = gpu3dDuring.length ? Math.max(...gpu3dDuring) : null;
const result = {
  base,
  tier,
  cameraFps,
  hand,
  seconds,
  render,
  inference,
  control,
  camera: { videoFps: round(raw.cameraFrames / elapsed), outputsPerSecond: round(raw.outputTimes.length / elapsed) },
  app: { fps: raw.state.fps, tier: raw.state.tier, mode: raw.state.qualityMode, handCount: raw.state.handCount },
  // 别的程序对显卡的占用：测量前后各看一眼，测量期间每秒记一次（含被测页面自己）。
  // 下列任意一条成立就说明这次测量被抢了显卡，数字不作数：
  //  - 前后的读数到了 BUSY_GPU_PERCENT；
  //  - 测量期间总占用到了 90%（被测页面自己最高约 83%，另一边的程序一开就是 94%～100%）；
  //  - 出现了一次 400ms 以上的推理，或者中位数超过 160ms（显卡空闲时分别是 150ms 以内、60ms 以内）。
  load: {
    gpu3dBefore,
    gpu3dAfter,
    gpu3dDuringMax: gpu3dDuringMax === null ? null : Math.round(gpu3dDuringMax),
    gpu3dDuring: gpu3dDuring.map((value) => Math.round(value)),
    contended:
      [gpu3dBefore, gpu3dAfter].some((value) => value !== null && value >= BUSY_GPU_PERCENT) ||
      (gpu3dDuringMax !== null && gpu3dDuringMax >= 90) ||
      (inference.maxMs !== null && inference.maxMs > 400) ||
      (inference.medianMs !== null && inference.medianMs > 160),
  },
  errors,
};
console.log(JSON.stringify(result));
if (out) writeFileSync(out, JSON.stringify(result, null, 2));
process.exit(errors.length ? 1 : 0);
