import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AppSnapshot } from '../../src/app/App';
import type { HandObservation } from '../../src/gesture/types';
import { makeHandFrame, seededRandom as rng, type HandPose } from './helpers/hand';

/**
 * 浏览器端到端测试：对生产构建产物跑真实的 Chromium。
 *
 * 手势部分不依赖摄像头：用参数化合成手生成关键点，通过页面的调试接口送进
 * **与真实摄像头完全相同的手势管线**（分类 → 滤波 → 状态机 → 场景）。
 */

const ENTRY = '/?skipIntro&q=medium';
const FRAME_MS = 33; // 约 30Hz，与真实推理节奏一致

/**
 * 打开页面并等到可交互状态。
 * 入口带 skipIntro，片头立即结束；首次访问（每个测试的浏览器上下文都是全新的）片头结束后会自动弹出
 * 手势指南，它带着一层遮罩会挡住所有点击——正是真实用户第一次打开时看到的画面。
 */
async function open(page: Page, options: { keepGuide?: boolean } = {}): Promise<string[]> {
  const errors: string[] = [];
  page.on('console', (message) => {
    const text = message.text();
    // 字体等次要资源 404 不算失败；着色器 / GL 错误必须暴露
    if (message.type() === 'error' && !/Failed to load resource/.test(text)) errors.push(text);
    if (/GL_INVALID|Shader Error|ERROR: 0:|Framebuffer is incomplete/.test(text)) errors.push(text);
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(ENTRY);
  await page.waitForFunction(() => Boolean((window as unknown as { __aurora?: unknown }).__aurora), null, { timeout: 30000 });
  await expect.poll(async () => (await snapshot(page)).intro, { timeout: 20000 }).toBe('done');
  if (!options.keepGuide) await dismissGuide(page);
  return errors;
}

/** 关掉首次访问自动弹出的手势指南（没弹出则不动） */
async function dismissGuide(page: Page): Promise<void> {
  const guide = page.getByTestId('guide');
  await expect(guide).toBeVisible({ timeout: 8000 });
  await page.getByTestId('btn-guide-start').click();
  await expect(guide).toBeHidden({ timeout: 5000 });
}

const snapshot = (page: Page): Promise<AppSnapshot> =>
  page.evaluate(() => (window as unknown as { __aurora: { snapshot: () => AppSnapshot } }).__aurora.snapshot());

interface InjectedFrame {
  at: number;
  obs: HandObservation[];
}

const pageNow = (page: Page): Promise<number> => page.evaluate(() => performance.now());

/**
 * 把一段手势帧按固定节奏送进手势管线，**逐帧按真实时间到达**（约 30Hz，与真实推理一致），
 * 全部送完后才返回。场景里有不少按「帧间增量」工作的逻辑（双手缩放、指针跟随），
 * 一次性灌入与真实使用不等价，所以这里老老实实按时间投递。
 */
async function inject(page: Page, frames: Array<HandObservation[]>, base?: number): Promise<void> {
  const start = base ?? (await pageNow(page));
  const payload: InjectedFrame[] = frames.map((obs, i) => ({ at: start + i * FRAME_MS, obs }));
  await page.evaluate(
    (list) =>
      new Promise<void>((resolve) => {
        const api = (window as unknown as { __aurora: { inject: (obs: HandObservation[], at: number) => void } }).__aurora;
        let pending = list.length;
        if (pending === 0) resolve();
        for (const frame of list) {
          window.setTimeout(() => {
            api.inject(frame.obs, frame.at);
            if (--pending === 0) resolve();
          }, Math.max(0, frame.at - performance.now()));
        }
      }),
    payload,
  );
}

interface CardPointer {
  id: string;
  x: number;
  y: number;
  state: string;
}

const cardPointers = (page: Page): Promise<CardPointer[]> =>
  page.evaluate(() => (window as unknown as { __aurora: { cardPointers: () => CardPointer[] } }).__aurora.cardPointers());

const cardPosition = async (page: Page, id: string): Promise<CardPointer | undefined> => (await cardPointers(page)).find((card) => card.id === id);

/**
 * 在页面内部按固定节奏逐帧注入一段手势（不受测试进程与页面之间往返耗时的影响，
 * 节奏稳定在约 30Hz——超过 180ms 没有新观测，手就会被判定离开）。
 *
 * 位置用「屏幕坐标」给出：与用户在镜像预览里看到的一致，也是场景里照片卡片所在的坐标系。
 * 手部关键点是按未镜像的摄像头画面给出的，所以注入前把 x 翻转。
 */
interface PerformScript {
  pose: HandPose;
  steps: number;
  /** 每帧跟随这张卡片此刻的位置 */
  cardId?: string;
  /** 或者：从 from 匀速移动到 to */
  from?: { x: number; y: number };
  to?: { x: number; y: number };
}

async function perform(page: Page, script: PerformScript, intervalMs = FRAME_MS): Promise<void> {
  const template = makeHandFrame({ pose: script.pose, pointer: { x: 0, y: 0 }, jitter: 0 });
  await page.evaluate(
    (run) =>
      new Promise<void>((resolve) => {
        const api = (window as unknown as { __aurora: { inject: (obs: HandObservation[], at: number) => void; cardPointers: () => CardPointer[] } }).__aurora;
        const jitter = (): number => (Math.random() - 0.5) * 0.004;
        let index = 0;
        const step = (): void => {
          if (index >= run.steps) {
            resolve();
            return;
          }
          let x: number;
          let y: number;
          if (run.cardId) {
            const card = api.cardPointers().find((entry) => entry.id === run.cardId);
            if (!card) {
              resolve();
              return;
            }
            x = 1 - card.x;
            y = card.y;
          } else {
            const from = run.from ?? { x: 0.5, y: 0.5 };
            const to = run.to ?? from;
            const k = run.steps > 1 ? index / (run.steps - 1) : 0;
            x = 1 - (from.x + (to.x - from.x) * k);
            y = from.y + (to.y - from.y) * k;
          }
          const observation: HandObservation = {
            handedness: 'Right',
            handednessScore: 0.95,
            landmarks: run.template.landmarks.map((point) => ({ x: x + point.x + jitter(), y: y + point.y + jitter(), z: point.z })),
            worldLandmarks: run.template.worldLandmarks,
          };
          api.inject([observation], performance.now());
          index++;
          window.setTimeout(step, run.intervalMs);
        };
        step();
      }),
    { ...script, template: { landmarks: template.landmarks, worldLandmarks: template.worldLandmarks }, intervalMs },
  );
}

/** 让场景稳定推进一段时间 */
const settle = (page: Page, ms: number) => page.waitForTimeout(ms);

/** 生成一段固定姿态的手势帧，带轻微抖动 */
function holdPose(pose: HandPose, frames: number, pointer = { x: 0.5, y: 0.5 }, seed = 1): HandObservation[][] {
  const random = rng(seed);
  return Array.from({ length: frames }, (_, i) => [
    makeHandFrame({ pose, pointer: { x: pointer.x, y: pointer.y + Math.sin(i * 0.4) * 0.004 }, jitter: 0.0025, rng: random }),
  ]);
}

test.describe('加载与基础画面', () => {
  test('页面加载无报错，三维画布确实在渲染', async ({ page }) => {
    const errors = await open(page);
    await settle(page, 2500);
    const stats = await page.evaluate(async () => {
      const source = document.getElementById('scene') as HTMLCanvasElement;
      const probe = document.createElement('canvas');
      probe.width = 160;
      probe.height = 90;
      const context = probe.getContext('2d')!;
      // 在下一帧、应用渲染之后立刻取样（WebGL 绘制缓冲只在同一帧内有效）
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          context.drawImage(source, 0, 0, probe.width, probe.height);
          resolve();
        }),
      );
      const data = context.getImageData(0, 0, probe.width, probe.height).data;
      let lit = 0;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const l = data[i] + data[i + 1] + data[i + 2];
        if (l > 30) lit++;
        sum += l;
      }
      return { litRatio: lit / (data.length / 4), mean: sum / (data.length / 4), width: source.width, height: source.height };
    });
    expect(stats.width).toBeGreaterThan(600);
    expect(stats.litRatio).toBeGreaterThan(0.12);
    expect(stats.mean).toBeGreaterThan(6);
    expect(errors).toEqual([]);
  });

  test('片头跳过后树处于构建完成状态', async ({ page }) => {
    await open(page);
    await expect.poll(async () => (await snapshot(page)).intro, { timeout: 15000 }).toBe('done');
    const state = await snapshot(page);
    expect(state.build).toBeCloseTo(1, 3);
    expect(state.morph).toBeCloseTo(0, 3);
    expect(state.photos.count).toBeGreaterThanOrEqual(6);
  });

  test('完整片头（不跳过）能自行播放到结束', async ({ page }) => {
    await page.goto('/?q=low');
    await page.waitForFunction(() => Boolean((window as unknown as { __aurora?: unknown }).__aurora));
    await expect.poll(async () => (await snapshot(page)).intro, { timeout: 40000 }).toBe('done');
    expect((await snapshot(page)).build).toBeCloseTo(1, 3);
  });

  test('窗口尺寸变化后画布跟随且不报错', async ({ page }) => {
    const errors = await open(page);
    await settle(page, 800);
    await page.setViewportSize({ width: 900, height: 1200 });
    await settle(page, 800);
    const portrait = await page.evaluate(() => ({ w: (document.getElementById('scene') as HTMLCanvasElement).width, body: document.body.scrollWidth }));
    await page.setViewportSize({ width: 1280, height: 720 });
    await settle(page, 800);
    expect(portrait.w).toBeGreaterThan(600);
    expect(portrait.body).toBeLessThanOrEqual(900);
    expect(errors).toEqual([]);
  });

  test('主应用：生产构建带内容安全策略，发往外部的请求被拦截且不会真的发出去', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    const notes: string[] = [];
    page.on('console', (message) => notes.push(message.text()));
    await open(page);
    const policy = await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '');
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("connect-src 'self'");
    const outcome = await page.evaluate(() =>
      fetch('https://example.invalid/telemetry-ping')
        .then(() => 'resolved')
        .catch((error: Error) => `rejected: ${error.message}`),
    );
    expect(outcome).toContain('rejected');
    // 浏览器层面没有发出这个请求；控制台里留下了网络守卫的记录
    expect(requests.filter((url) => url.includes('example.invalid'))).toEqual([]);
    await expect.poll(() => notes.some((text) => text.includes('example.invalid/telemetry-ping'))).toBe(true);
  });

  test('生产构建：页面里的内联启动脚本被内容安全策略放行，应用启动后启动面板消失', async ({ page }) => {
    await open(page);
    // 内联脚本被执行过（策略里按内容哈希放行了它）；被拦掉的话这个标记不会存在
    expect(await page.evaluate(() => (window as unknown as { __bootScript?: string }).__bootScript)).toBe('ran');
    await expect(page.locator('#boot')).toHaveCount(0);
    await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(2, 4, 15)');
  });

  for (const [label, file] of [
    ['源码', '../../index.html'],
    ['构建产物', '../../dist/index.html'],
  ] as const) {
    test(`${label} index.html 直接从磁盘打开（file://）：给出深色的说明页，而不是白屏`, async ({ browser }) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(pathToFileURL(fileURLToPath(new URL(file, import.meta.url))).href);
      await expect(page.getByRole('alert')).toContainText('不能直接双击 index.html 打开');
      await expect(page.locator('#boot')).toContainText('start.bat');
      await expect(page.locator('#boot')).toContainText('本地服务器');
      await expect(page.getByRole('link', { name: 'http://127.0.0.1:5173/' })).toHaveAttribute('href', 'http://127.0.0.1:5173/');
      await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(2, 4, 15)');
      await expect(page.locator('#boot')).toHaveCSS('background-color', 'rgb(2, 4, 15)');
      // 截图留证：从磁盘打开时看到的就是这一屏
      await test.info().attach('opened-from-disk', { body: await page.screenshot(), contentType: 'image/png' });
      await context.close();
    });
  }

  test('acceptance.html 直接从磁盘打开（file://）：同样给出说明', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(pathToFileURL(fileURLToPath(new URL('../../acceptance.html', import.meta.url))).href);
    await expect(page.getByRole('alert')).toContainText('不能直接双击 acceptance.html 打开');
    await expect(page.getByRole('link', { name: 'http://127.0.0.1:5173/acceptance.html' })).toHaveAttribute(
      'href',
      'http://127.0.0.1:5173/acceptance.html',
    );
    await expect(page.locator('#boot')).toHaveCSS('background-color', 'rgb(2, 4, 15)');
    await context.close();
  });

  test('验收页（生产构建）：启动后启动面板消失', async ({ page }) => {
    await page.goto('/acceptance.html');
    await page.waitForFunction(() => Boolean((window as unknown as { __acceptance?: unknown }).__acceptance), null, { timeout: 30000 });
    await expect(page.locator('#boot')).toHaveCount(0);
  });

  test('首次访问：片头结束后出现手势指南，摄像头不会自动启动', async ({ page }) => {
    await page.addInitScript(() => {
      const counter = { calls: 0 };
      (window as unknown as { __gumCalls: typeof counter }).__gumCalls = counter;
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = ((constraints: MediaStreamConstraints) => {
        counter.calls++;
        return original(constraints);
      }) as typeof navigator.mediaDevices.getUserMedia;
    });
    const errors = await open(page, { keepGuide: true });
    // 指南列出全部核心手势，并明确说明画面只在本地识别
    const guide = page.getByTestId('guide');
    await expect(guide).toContainText('握拳');
    await expect(guide).toContainText('张开手掌');
    await expect(guide).toContainText('启动摄像头');
    await expect(guide).toContainText('不会上传');
    expect(await page.evaluate(() => (window as unknown as { __gumCalls: { calls: number } }).__gumCalls.calls)).toBe(0);
    // 遮罩挡住画面：点「开始体验」后才能操作
    await dismissGuide(page);
    await page.getByTestId('btn-morph-galaxy').click({ timeout: 5000 });
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 10000 }).toBeGreaterThan(0.9);
    // 重播片头后不会再弹一次
    await page.getByTestId('btn-replay').click();
    await expect.poll(async () => (await snapshot(page)).intro, { timeout: 60000 }).toBe('done');
    await expect(guide).toBeHidden();
    // 随时可以再打开
    await page.getByTestId('btn-guide').click();
    await expect(guide).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(guide).toBeHidden();
    expect(errors).toEqual([]);
  });
});

test.describe('鼠标备用操作', () => {
  test('拖动旋转、滚轮缩放', async ({ page }) => {
    await open(page);
    await settle(page, 600);
    const before = await snapshot(page);
    await page.mouse.move(800, 500);
    await page.mouse.down();
    await page.mouse.move(560, 460, { steps: 12 });
    await page.mouse.up();
    await settle(page, 500);
    const rotated = await snapshot(page);
    expect(Math.abs(rotated.rig.theta - before.rig.theta)).toBeGreaterThan(0.08);

    await page.mouse.wheel(0, -600);
    await settle(page, 900);
    const zoomed = await snapshot(page);
    expect(zoomed.rig.radius).toBeLessThan(rotated.rig.radius - 1);
  });

  test('点击照片进入展示，点击空白处关闭', async ({ page }) => {
    await open(page);
    await settle(page, 1500);
    const pointers = await page.evaluate(() =>
      (window as unknown as { __aurora: { cardPointers: () => Array<{ id: string; x: number; y: number; state: string }> } }).__aurora.cardPointers(),
    );
    const target = pointers.find((card) => card.state === 'orbit' && card.x > 0.2 && card.x < 0.8 && card.y > 0.2 && card.y < 0.8);
    expect(target).toBeTruthy();
    await page.mouse.click(target!.x * 1600, target!.y * 900);
    await expect.poll(async () => (await snapshot(page)).photos.focused, { timeout: 8000 }).toBe(target!.id);
    await page.mouse.click(80, 450);
    await expect.poll(async () => (await snapshot(page)).photos.focused, { timeout: 8000 }).toBeNull();
  });
});

test.describe('控制面板', () => {
  test('散成星河 / 聚合成树按钮连续控制粒子形态', async ({ page }) => {
    await open(page);
    await page.getByTestId('btn-morph-galaxy').click();
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 10000 }).toBeGreaterThan(0.9);
    await page.getByTestId('btn-morph-tree').click();
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 10000 }).toBeLessThan(0.1);
  });

  test('能量爆发有完整的时间线并能自行结束', async ({ page }) => {
    await open(page);
    await page.getByTestId('btn-burst').click();
    await expect.poll(async () => (await snapshot(page)).burstTime, { timeout: 3000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await snapshot(page)).burstTime, { timeout: 12000 }).toBe(-1);
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 6000 }).toBeLessThan(0.1);
  });

  test('画质按钮在 自动 / 高 / 中 / 低 之间循环', async ({ page }) => {
    await open(page);
    // 入口用 q=medium 固定在中画质：再点一次进低画质，然后回到自动
    expect((await snapshot(page)).qualityMode).toBe('medium');
    await page.getByTestId('btn-quality').click();
    await expect.poll(async () => (await snapshot(page)).tier).toBe('low');
    await page.getByTestId('btn-quality').click();
    await expect.poll(async () => (await snapshot(page)).qualityMode).toBe('auto');
    await page.getByTestId('btn-quality').click();
    await expect.poll(async () => (await snapshot(page)).qualityMode).toBe('high');
    await page.getByTestId('btn-quality').click();
    await expect.poll(async () => (await snapshot(page)).qualityMode).toBe('medium');
  });

  test('上传照片会生成新的拍立得卡片', async ({ page }) => {
    await open(page);
    const before = (await snapshot(page)).photos.count;
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    await page.getByTestId('file-input').setInputFiles([
      { name: 'a.png', mimeType: 'image/png', buffer: png },
      { name: 'b.png', mimeType: 'image/png', buffer: png },
    ]);
    await expect.poll(async () => (await snapshot(page)).photos.count, { timeout: 8000 }).toBeGreaterThanOrEqual(before);
    await expect(page.getByTestId('toast-region')).toContainText('已添加 2 张照片');
  });

  test('截图按钮会下载 PNG', async ({ page }) => {
    await open(page);
    const download = page.waitForEvent('download', { timeout: 10000 });
    await page.getByTestId('btn-screenshot').click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^aurora-tree-.*\.png$/);
  });

  test('音乐按钮：点击开启，再点关闭', async ({ page }) => {
    await open(page);
    await settle(page, 400);
    expect((await snapshot(page)).musicOn).toBe(false);
    await page.getByTestId('btn-music').click();
    await expect.poll(async () => (await snapshot(page)).musicOn, { timeout: 5000 }).toBe(true);
    await page.getByTestId('btn-music').click();
    await expect.poll(async () => (await snapshot(page)).musicOn, { timeout: 5000 }).toBe(false);
  });

  test('手部骨骼显示开关：默认显示，点击后隐藏，再点恢复', async ({ page }) => {
    await open(page);
    const button = page.getByTestId('btn-skeleton');
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'false');
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
  });

  test('重播构建会重新走一遍片头', async ({ page }) => {
    await open(page);
    await settle(page, 500);
    await page.getByTestId('btn-replay').click();
    await expect.poll(async () => (await snapshot(page)).intro).toBe('playing');
    expect((await snapshot(page)).build).toBeLessThan(0.5);
    await page.getByTestId('btn-skip-intro').click();
    await expect.poll(async () => (await snapshot(page)).intro).toBe('done');
  });
});

test.describe('手势管线（合成关键点回放）', () => {
  test('张开手掌 → 粒子散成星河', async ({ page }) => {
    await open(page);
    await settle(page, 400);
    await inject(page, holdPose('open', 24));
    await expect.poll(async () => (await snapshot(page)).morphTarget ?? 0, { timeout: 5000 }).toBeGreaterThan(0.7);
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 8000 }).toBeGreaterThan(0.85);
  });

  test('握拳 → 粒子聚合成圣诞树', async ({ page }) => {
    await open(page);
    await settle(page, 400);
    const base = await page.evaluate(() => performance.now());
    await inject(page, holdPose('open', 24, { x: 0.5, y: 0.5 }, 3), base);
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 8000 }).toBeGreaterThan(0.6);
    await inject(page, holdPose('fist', 30, { x: 0.5, y: 0.5 }, 4), base + 24 * FRAME_MS);
    await expect.poll(async () => (await snapshot(page)).morphTarget ?? 1, { timeout: 5000 }).toBeLessThan(0.3);
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 8000 }).toBeLessThan(0.15);
  });

  test('张开 → 握拳的过渡是连续的', async ({ page }) => {
    await open(page);
    await inject(page, holdPose('open', 24, { x: 0.5, y: 0.5 }, 5));
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 8000 }).toBeGreaterThan(0.85);
    // 在页面内逐帧采样（同时记下渲染循环的动画时间），随后开始送入握拳的帧
    const sampling = page.evaluate(
      () =>
        new Promise<Array<{ m: number; target: number | null; e: number }>>((resolve) => {
          const api = (window as unknown as { __aurora: { snapshot: () => AppSnapshot } }).__aurora;
          const out: Array<{ m: number; target: number | null; e: number }> = [];
          const start = performance.now();
          const tick = (): void => {
            const state = api.snapshot();
            out.push({ m: state.morph, target: state.morphTarget, e: state.time });
            if (performance.now() - start < 3200) requestAnimationFrame(tick);
            else resolve(out);
          };
          requestAnimationFrame(tick);
        }),
    );
    await inject(page, holdPose('fist', 30, { x: 0.5, y: 0.5 }, 6));
    const samples = await sampling;
    expect(samples.length).toBeGreaterThan(60);
    // 找到扩散目标开始下降的那一帧，此后形态只能收缩
    const first = samples.findIndex((sample) => sample.target !== null && sample.target < 0.9);
    expect(first).toBeGreaterThan(0);
    // 形态是按动画时间做的指数缓动（速率约 3.2 / 秒）。逐帧核对：
    //  1) 单调不回升；2) 每帧的下降量不超过「朝着 0 收敛」时这一帧动画步长所能达到的量（没有跳变），留 15% 余量；
    //     握拳途中扩散目标一路降到 0，所以拿 0 当终点是最宽的上界
    //  3) 渲染循环单帧步长有 50ms 上限，主线程偶发卡顿时一次最多前进这么多，属于正常行为
    for (let i = first + 1; i < samples.length; i++) {
      const previous = samples[i - 1];
      const current = samples[i];
      expect(current.m).toBeLessThanOrEqual(previous.m + 1e-6);
      const dt = Math.max(0, current.e - previous.e);
      const expected = previous.m * (1 - Math.exp(-3.2 * dt));
      expect(previous.m - current.m, `frame ${i}`).toBeLessThan(expected * 1.15 + 0.002);
    }
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 8000 }).toBeLessThan(0.15);
  });

  test('没识别成张开手掌的手不会把树打散（指向、放松、捏合）', async ({ page }) => {
    await open(page);
    await settle(page, 400);
    const poses: HandPose[] = ['point', 'relax', 'pinch'];
    for (const [index, pose] of poses.entries()) {
      await inject(page, holdPose(pose, 24, { x: 0.5, y: 0.5 }, 20 + index));
      // 手在画面里，但扩散目标没有朝星河去
      const state = await snapshot(page);
      expect(state.handCount, pose).toBe(1);
      expect(state.morphTarget ?? 0, pose).toBeLessThan(0.05);
      expect(state.morph, pose).toBeLessThan(0.05);
    }
  });

  test('手掌左右移动 → 场景旋转，且不会产生跳变', async ({ page }) => {
    await open(page);
    await settle(page, 400);
    const before = await snapshot(page);
    const random = rng(9);
    // 手先静止稳定追踪，再匀速向右移动。输出坐标是镜像视图（与用户在屏幕上看到的一致），
    // 所以「向右」对应未镜像的摄像头画面 x 减小
    const frames: HandObservation[][] = [];
    for (let i = 0; i < 12; i++) frames.push([makeHandFrame({ pose: 'relax', pointer: { x: 0.3, y: 0.5 }, jitter: 0.002, rng: random })]);
    for (let i = 0; i < 30; i++) frames.push([makeHandFrame({ pose: 'relax', pointer: { x: 0.3 - i * 0.012, y: 0.5 }, jitter: 0.002, rng: random })]);
    await inject(page, frames);
    await settle(page, 400);
    const after = await snapshot(page);
    // 向右移动手掌 → 场景向右转（方位角减小）。手移动了约 0.36 个画面宽度，
    // 按相机增益 2.4 约转 0.8 弧度，加上松手后的惯性余量；绝不能被渲染帧率成倍放大
    const delta = before.rig.theta - after.rig.theta;
    expect(delta).toBeGreaterThan(0.35);
    expect(delta).toBeLessThan(1.8);
  });

  test('手掌上下移动 → 场景倾斜', async ({ page }) => {
    await open(page);
    await settle(page, 400);
    const before = await snapshot(page);
    const random = rng(10);
    // 手先静止稳定追踪，再匀速向上移动（画面 y 减小；输出坐标与用户在屏幕上看到的一致）
    const frames: HandObservation[][] = [];
    for (let i = 0; i < 12; i++) frames.push([makeHandFrame({ pose: 'relax', pointer: { x: 0.5, y: 0.62 }, jitter: 0.002, rng: random })]);
    for (let i = 0; i < 24; i++) frames.push([makeHandFrame({ pose: 'relax', pointer: { x: 0.5, y: 0.62 - i * 0.008 }, jitter: 0.002, rng: random })]);
    await inject(page, frames);
    await settle(page, 400);
    const after = await snapshot(page);
    // 向上移动手掌 → 仰角减小（视角压低）。手移动了约 0.18 个画面高度，按相机增益 2.4 约 0.43 弧度，加上惯性余量
    const delta = before.rig.phi - after.rig.phi;
    expect(delta).toBeGreaterThan(0.2);
    expect(delta).toBeLessThan(0.9);
    // 方位角不该被带动
    expect(Math.abs(after.rig.theta - before.rig.theta)).toBeLessThan(0.15);
  });

  test('快速挥手 → 触发能量爆发', async ({ page }) => {
    await open(page);
    await settle(page, 400);
    const random = rng(11);
    const frames: HandObservation[][] = [];
    for (let i = 0; i < 12; i++) frames.push([makeHandFrame({ pose: 'open', pointer: { x: 0.2, y: 0.5 }, jitter: 0.002, rng: random })]);
    // 6 帧内横扫 0.72 个画面宽度：约 3.6 画面/秒，是一次刻意的快速挥手
    for (let i = 0; i < 6; i++) frames.push([makeHandFrame({ pose: 'open', pointer: { x: 0.2 + (i + 1) * 0.12, y: 0.5 }, jitter: 0.002, rng: random })]);
    await inject(page, frames);
    await expect.poll(async () => (await snapshot(page)).burstTime, { timeout: 5000 }).toBeGreaterThan(0);
  });

  test('捏合抓住照片并跟随移动，松开后放回', async ({ page }) => {
    await open(page);
    await settle(page, 1500);
    const cards = await cardPointers(page);
    const target = cards.find((card) => card.state === 'orbit' && card.x > 0.25 && card.x < 0.75 && card.y > 0.25 && card.y < 0.75);
    expect(target).toBeTruthy();
    // 卡片一直在绕树公转：手先跟着卡片走（指向的手型，不捏合），稳定后再捏合
    await perform(page, { pose: 'point', steps: 14, cardId: target!.id });
    // 指向（不捏合）时，指到的照片高亮
    expect((await snapshot(page)).photos.hovered, '指向的照片应高亮').toBe(target!.id);
    const grabAt = (await cardPosition(page, target!.id))!;
    const rigBefore = (await snapshot(page)).rig;
    await perform(page, { pose: 'pinch', steps: 8, from: grabAt, to: grabAt });
    await expect.poll(async () => (await snapshot(page)).photos.grabbed, { timeout: 5000 }).toBe(target!.id);

    // 保持捏合并拖动：从抓取点向右上方匀速移动（共 0.16 × 0.08 个画面）
    const handAt = { x: grabAt.x + 0.16, y: grabAt.y - 0.08 };
    await perform(page, { pose: 'pinch', steps: 24, from: grabAt, to: handAt });
    // 手停在终点并保持捏合，等卡片跟上来（之后不能再停手不送帧：180ms 没有新观测手就算离开）
    await perform(page, { pose: 'pinch', steps: 10, from: handAt, to: handAt });
    expect((await snapshot(page)).photos.grabbed).toBe(target!.id);
    // 抓照片的这只手不旋转场景（照片抓取优先于场景旋转）。手在捏合期间移动了约 0.16 个画面宽度，
    // 若被当成导航会转约 0.38 弧度；留 0.1 的余量给指向阶段残留的惯性滑行
    const rigAfter = (await snapshot(page)).rig;
    expect(Math.abs(rigAfter.theta - rigBefore.theta)).toBeLessThan(0.1);
    expect(Math.abs(rigAfter.phi - rigBefore.phi)).toBeLessThan(0.1);
    const moved = (await cardPosition(page, target!.id))!;
    // 卡片跟着手走：此刻就在手底下，并且离开了原来的轨道位置
    expect(Math.hypot(moved.x - handAt.x, moved.y - handAt.y)).toBeLessThan(0.06);
    expect(Math.hypot(moved.x - grabAt.x, moved.y - grabAt.y)).toBeGreaterThan(0.08);

    // 松开：捏合结束，卡片放回轨道
    await perform(page, { pose: 'open', steps: 14, from: handAt, to: handAt });
    await expect.poll(async () => (await snapshot(page)).photos.grabbed, { timeout: 5000 }).toBeNull();
    await expect.poll(async () => (await cardPosition(page, target!.id))?.state, { timeout: 5000 }).not.toBe('grabbed');
  });

  test('双手拉开 → 场景放大', async ({ page }) => {
    await open(page);
    await settle(page, 500);
    const before = await snapshot(page);
    const random = rng(19);
    const twoHands = (gap: number, leftY: number, rightY: number): HandObservation[] => [
      makeHandFrame({ pose: 'open', pointer: { x: 0.5 - gap, y: leftY }, jitter: 0.0015, rng: random, handedness: 'Left' }),
      makeHandFrame({ pose: 'open', pointer: { x: 0.5 + gap, y: rightY }, jitter: 0.0015, rng: random, handedness: 'Right' }),
    ];
    const frames: HandObservation[][] = [];
    for (let i = 0; i < 16; i++) frames.push(twoHands(0.14, 0.5, 0.5));
    for (let i = 0; i < 30; i++) frames.push(twoHands(0.14 + i * 0.008, 0.5, 0.5));
    await inject(page, frames);
    // 两只手都在场时场景已经开始放大
    const during = await snapshot(page);
    expect(during.handCount).toBe(2);
    expect(during.rig.radius).toBeLessThan(before.rig.radius - 1);
    // 手离开后缩放结果保留（相机不会弹回去）
    await settle(page, 900);
    const after = await snapshot(page);
    expect(after.handCount).toBe(0);
    expect(after.rig.radius).toBeLessThan(before.rig.radius - 1.5);
  });

  test('手离开后形态保持，再缓慢收回成树', async ({ page }) => {
    await open(page);
    await settle(page, 400);
    await inject(page, holdPose('open', 24, { x: 0.5, y: 0.5 }, 21));
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 8000 }).toBeGreaterThan(0.85);
    await expect.poll(async () => (await snapshot(page)).morph, { timeout: 12000 }).toBeLessThan(0.2);
  });
});
