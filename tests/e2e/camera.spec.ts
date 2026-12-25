import { expect, test, type Page } from '@playwright/test';
import type { AppSnapshot } from '../../src/app/App';

/**
 * 真实摄像头端到端测试（需要机器上有摄像头）。
 *
 *   npm run e2e:camera                                  # 用浏览器的默认摄像头
 *   E2E_CAMERA_NAME=Integrated npm run e2e:camera       # 指定摄像头（设备名的一部分）
 *
 * 走的是与用户完全相同的路径：点击「启动摄像头」→ 浏览器向真实设备取流 → 本地加载模型 →
 * MediaPipe 对真实画面持续推理 → 点击「关闭摄像头」后设备被彻底释放。
 * 期间监视页面发出的每一个网络请求，并停留足够久（覆盖 MediaPipe 内置上报的 60 秒周期），
 * 断言没有任何请求离开本机。
 *
 * 这个测试不需要镜头前有手：它验证的是设备、推理与隐私链路。真人手势的成功率
 * 由 acceptance.html 的验收流程统计。
 */

// 跑全量端到端测试（npm run e2e）时跳过——那可能在没有摄像头的机器上跑；
// 只有显式指定这个文件，或设置 E2E_CAMERA=1 时才执行
const explicit = process.env.E2E_CAMERA === '1' || process.argv.some((arg) => arg.includes('camera.spec'));
test.skip(!explicit, '需要真实摄像头：npm run e2e:camera（或 E2E_CAMERA=1）后运行');
test.use({ permissions: ['camera'], video: 'on' });

/** 想用的摄像头（设备名的一部分）；不指定就用浏览器的默认设备 */
const CAMERA_NAME = (process.env.E2E_CAMERA_NAME ?? '').trim();
const ENTRY = `/?skipIntro&q=medium${CAMERA_NAME ? `&camera=${encodeURIComponent(CAMERA_NAME)}` : ''}`;
/**
 * 停留时长：要长于 MediaPipe 内置上报的周期（每个识别器实例创建后 60 秒一次），
 * 给它足够的机会「试图出网」
 */
const HOLD_MS = 68_000;

const snapshot = (page: Page): Promise<AppSnapshot> =>
  page.evaluate(() => (window as unknown as { __aurora: { snapshot: () => AppSnapshot } }).__aurora.snapshot());

async function open(page: Page): Promise<void> {
  // 记下 getUserMedia 交出的每一个 MediaStream，停止后逐个检查 track 是否真的结束
  await page.addInitScript(() => {
    const bucket: MediaStream[] = [];
    (window as unknown as { __streams: MediaStream[] }).__streams = bucket;
    const media = navigator.mediaDevices;
    if (!media?.getUserMedia) return;
    const original = media.getUserMedia.bind(media);
    media.getUserMedia = (async (constraints: MediaStreamConstraints) => {
      const stream = await original(constraints);
      bucket.push(stream);
      return stream;
    }) as typeof media.getUserMedia;
  });
  await page.goto(ENTRY);
  await page.waitForFunction(() => Boolean((window as unknown as { __aurora?: unknown }).__aurora), null, { timeout: 30000 });
  await expect.poll(async () => (await snapshot(page)).intro, { timeout: 20000 }).toBe('done');
  const guide = page.getByTestId('guide');
  if (await guide.isVisible()) {
    await page.getByTestId('btn-guide-start').click();
    await expect(guide).toBeHidden();
  }
}

const streamsState = (page: Page): Promise<Array<{ tracks: Array<{ kind: string; state: string }> }>> =>
  page.evaluate(() =>
    (window as unknown as { __streams: MediaStream[] }).__streams.map((stream) => ({
      tracks: stream.getVideoTracks().map((track) => ({ kind: track.kind, state: track.readyState })),
    })),
  );

const readVideo = (page: Page): Promise<{ width: number; height: number; paused: boolean; live: boolean; currentTime: number } | null> =>
  page.evaluate(() => {
    const element = document.querySelector('[data-testid="camera-preview"] video') as HTMLVideoElement | null;
    if (!element) return null;
    return {
      width: element.videoWidth,
      height: element.videoHeight,
      paused: element.paused,
      live: element.srcObject instanceof MediaStream,
      currentTime: element.currentTime,
    };
  });

test('真实摄像头：启动 → 本地推理 → 持续运行不出网 → 关闭并彻底释放', async ({ page }) => {
  test.setTimeout(240_000);
  const startedAt = Date.now();
  const errors: string[] = [];
  const requests: string[] = [];
  const blocked: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'error' && !/Failed to load resource/.test(text)) errors.push(text);
    if (text.includes('已拦截')) blocked.push(`+${((Date.now() - startedAt) / 1000).toFixed(1)}s ${text}`);
  });
  page.on('request', (request) => requests.push(request.url()));

  await open(page);
  // 摄像头默认不启动：到目前为止没有向设备取过流
  expect(await streamsState(page)).toEqual([]);
  await expect(page.getByTestId('btn-camera')).toBeVisible();

  /* ---------- 启动 ---------- */
  await page.getByTestId('btn-camera').click();
  await expect.poll(async () => (await snapshot(page)).camera, { timeout: 20000 }).toBe('streaming');
  // 指定了摄像头时，应用会先开默认设备（授权之后才拿得到设备名），再自动切到指定的那一台
  if (CAMERA_NAME) {
    await expect
      .poll(async () => (await snapshot(page)).cameraLabel.toLowerCase(), { timeout: 40000 })
      .toContain(CAMERA_NAME.toLowerCase());
  }
  // 模型在本地加载并开始推理循环：识别器离开 loading，进入「正在找手」（镜头前没有手）
  await expect.poll(async () => (await snapshot(page)).tracker, { timeout: 45000 }).toMatch(/^(searching|tracking)$/);
  const readyMs = Date.now() - startedAt;
  const running = await snapshot(page);
  expect(running.delegate).toMatch(/^(GPU|CPU)$/);
  expect(running.handCount).toBe(0);
  if (CAMERA_NAME) expect(running.cameraLabel.toLowerCase()).toContain(CAMERA_NAME.toLowerCase());

  const video = await readVideo(page);
  expect(video).not.toBeNull();
  expect(video!.width).toBeGreaterThan(0);
  expect(video!.paused).toBe(false);
  expect(video!.live).toBe(true);

  // 每一次取流都只要视频、不要麦克风；当前这一路是 live，之前被替换掉的（自动切换摄像头）已经结束
  const streams = await streamsState(page);
  expect(streams.length).toBeGreaterThanOrEqual(1);
  expect(streams.at(-1)!.tracks.length).toBeGreaterThanOrEqual(1);
  expect(streams.at(-1)!.tracks.every((track) => track.state === 'live')).toBe(true);
  expect(streams.every((stream) => stream.tracks.every((track) => track.kind === 'video'))).toBe(true);
  expect(streams.slice(0, -1).every((stream) => stream.tracks.every((track) => track.state === 'ended'))).toBe(true);

  /* ---------- 持续运行，覆盖内置上报周期 ---------- */
  const framesA = video!.currentTime;
  const holdStartedAt = Date.now();
  await page.waitForTimeout(HOLD_MS);
  const framesB = (await readVideo(page))!.currentTime;
  // 画面一直在推进（设备没有被系统挂起）
  expect(framesB - framesA).toBeGreaterThan(10);
  // 画面尺寸没变的情况下识别器仍在运行
  expect((await snapshot(page)).camera).toBe('streaming');
  expect((await snapshot(page)).tracker).toMatch(/^(searching|tracking)$/);

  const meta = await page.evaluate(() => ({
    tracker: document.querySelector('[data-testid="tracker-chip"]')?.textContent ?? '',
    compute: document.querySelector('[data-testid="compute-chip"]')?.textContent ?? '',
    device: (document.querySelector('[data-testid="camera-device"]') as HTMLSelectElement | null)?.selectedOptions[0]?.textContent ?? '',
    devices: Array.from((document.querySelector('[data-testid="camera-device"]') as HTMLSelectElement | null)?.options ?? []).map(
      (option) => option.textContent,
    ),
  }));
  const foreign = requests.filter((url) => !url.startsWith('http://127.0.0.1:') && !url.startsWith('data:') && !url.startsWith('blob:'));
  // 没有任何请求离开本机；内置上报如果发生，一定被守卫拦下并留下日志
  expect(foreign).toEqual([]);
  expect(requests.filter((url) => /googleapis|google\.com/.test(url))).toEqual([]);
  // 停留超过了上报周期：内置上报至少「试图」出网一次，并且确实被拦住了
  expect(Date.now() - holdStartedAt).toBeGreaterThan(60_000);
  expect(blocked.length).toBeGreaterThanOrEqual(1);
  expect(blocked.every((line) => line.includes('odml.pa.googleapis.com'))).toBe(true);

  /* ---------- 关闭 ---------- */
  await page.getByTestId('btn-camera-stop').click();
  await expect.poll(async () => (await snapshot(page)).camera, { timeout: 10000 }).toBe('idle');
  expect((await snapshot(page)).tracker).toBe('off');
  await expect.poll(() => streamsState(page).then((all) => all.every((stream) => stream.tracks.every((track) => track.state === 'ended'))), { timeout: 10000 }).toBe(true);
  expect(await page.evaluate(() => (document.querySelector('[data-testid="camera-preview"] video') as HTMLVideoElement | null)?.srcObject ?? null)).toBeNull();
  expect(errors).toEqual([]);

  // 把实测数据写进测试输出，供验收报告引用
  console.log(
    JSON.stringify({
      camera: running.cameraLabel,
      cameraReadyMs: readyMs,
      video: { width: video!.width, height: video!.height },
      delegate: running.delegate,
      chips: meta,
      secondsPlayed: Number((framesB - framesA).toFixed(1)),
      secondsHeld: Number(((Date.now() - holdStartedAt) / 1000).toFixed(1)),
      streams: streams.length,
      requests: requests.length,
      foreignRequests: foreign.length,
      blockedAttempts: blocked.length,
      blockedLogs: blocked.slice(0, 6),
      externalModels: requests.filter((url) => /hand_landmarker|wasm/.test(url)).map((url) => url.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')),
    }),
  );
});
