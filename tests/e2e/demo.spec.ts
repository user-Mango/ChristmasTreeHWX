import { expect, test, type Page } from '@playwright/test';
import type { AppSnapshot } from '../../src/app/App';
import type { HandObservation } from '../../src/gesture/types';
import { makeHandFrame, seededRandom as rng, type HandPose } from './helpers/hand';

/**
 * 演示录屏（不计入测试结论）：按固定剧本把主应用完整走一遍，由 Playwright 录成视频。
 *
 *   npm run demo:record        # 等价于 DEMO=1 npx playwright test tests/e2e/demo.spec.ts
 *
 * 这里的手势全部是**参数化合成的手部关键点**，经调试接口送入与真实摄像头相同的手势管线。
 * 录屏画面上一直挂着「合成关键点 · 非真实摄像头」的说明，避免被误当成真机手势录像。
 * 平时跑 `npm run e2e` 时跳过。
 */

test.skip(!process.env.DEMO, '录屏专用：npm run demo:record（或 DEMO=1）后运行');
test.use({ viewport: { width: 1600, height: 900 }, video: { mode: 'on', size: { width: 1600, height: 900 } } });

const ENTRY = '/?q=high';
const FRAME_MS = 33;

const snapshot = (page: Page): Promise<AppSnapshot> =>
  page.evaluate(() => (window as unknown as { __aurora: { snapshot: () => AppSnapshot } }).__aurora.snapshot());

interface CardPointer {
  id: string;
  x: number;
  y: number;
  state: string;
}

/** 在页面上挂一条字幕（始终带「合成关键点」说明），录屏里每一幕都在说自己在演示什么 */
async function caption(page: Page, text: string): Promise<void> {
  await page.evaluate((line) => {
    const id = 'demo-caption';
    let host = document.getElementById(id);
    if (!host) {
      host = document.createElement('div');
      host.id = id;
      host.style.cssText =
        'position:fixed;left:50%;bottom:62px;transform:translateX(-50%);z-index:9999;display:grid;gap:5px;' +
        'padding:10px 18px;border-radius:12px;background:rgba(4,10,28,0.78);border:1px solid rgba(143,211,255,0.35);' +
        'color:#eaf2ff;text-align:center;pointer-events:none;font-family:"Microsoft YaHei UI","PingFang SC",system-ui,sans-serif';
      host.innerHTML =
        '<div data-role="step" style="font-size:19px;font-weight:600;letter-spacing:0.04em"></div>' +
        '<div style="font-size:12px;letter-spacing:0.08em;color:rgba(200,224,255,0.78)">演示录屏 · 手势为合成关键点注入（非真实摄像头）</div>';
      document.body.append(host);
    }
    (host.querySelector('[data-role="step"]') as HTMLElement).textContent = line;
  }, text);
}

interface PerformScript {
  pose: HandPose;
  steps: number;
  cardId?: string;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  handedness?: 'Left' | 'Right';
}

/** 与 app.spec.ts 相同的做法：在页面内部按 30Hz 逐帧注入（屏幕坐标，注入前翻转 x） */
async function perform(page: Page, script: PerformScript, intervalMs = FRAME_MS): Promise<void> {
  const template = makeHandFrame({ pose: script.pose, pointer: { x: 0, y: 0 }, jitter: 0, handedness: script.handedness ?? 'Right' });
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
          api.inject(
            [
              {
                handedness: 'Right',
                handednessScore: 0.95,
                landmarks: run.template.landmarks.map((point) => ({ x: x + point.x + jitter(), y: y + point.y + jitter(), z: point.z })),
                worldLandmarks: run.template.worldLandmarks,
              },
            ],
            performance.now(),
          );
          index++;
          window.setTimeout(step, run.intervalMs);
        };
        step();
      }),
    { ...script, template: { landmarks: template.landmarks, worldLandmarks: template.worldLandmarks }, intervalMs },
  );
}

/** 双手：左手在左、右手在右。缩放演示用捏合手型（任务书：双手捏合拉开 → 放大） */
async function performTwoHands(page: Page, gaps: number[], y = 0.5, pose: HandPose = 'pinch'): Promise<void> {
  await page.evaluate(
    (run) =>
      new Promise<void>((resolve) => {
        const api = (window as unknown as { __aurora: { inject: (obs: HandObservation[], at: number) => void } }).__aurora;
        let index = 0;
        const step = (): void => {
          if (index >= run.gaps.length) {
            resolve();
            return;
          }
          const gap = run.gaps[index++];
          const hands = [
            { handedness: 'Left' as const, sign: -1, template: run.left },
            { handedness: 'Right' as const, sign: 1, template: run.right },
          ].map((entry) => ({
            handedness: entry.handedness,
            handednessScore: 0.95,
            landmarks: entry.template.landmarks.map((point) => ({ x: 1 - (0.5 + entry.sign * gap) + point.x, y: run.y + point.y, z: point.z })),
            worldLandmarks: entry.template.worldLandmarks,
          }));
          api.inject(hands, performance.now());
          window.setTimeout(step, run.intervalMs);
        };
        step();
      }),
    {
      gaps,
      y,
      intervalMs: FRAME_MS,
      left: makeHandFrame({ pose, pointer: { x: 0, y: 0 }, jitter: 0, handedness: 'Left' }),
      right: makeHandFrame({ pose, pointer: { x: 0, y: 0 }, jitter: 0, handedness: 'Right' }),
    },
  );
}

/** 照片卡片的屏幕坐标（0..1） */
const cardPointers = (page: Page): Promise<CardPointer[]> =>
  page.evaluate(() => (window as unknown as { __aurora: { cardPointers: () => CardPointer[] } }).__aurora.cardPointers());

/**
 * 给双手挑一个不碰照片卡片的高度：捏合中的手指到卡片就会把它抓走。
 * 在几个候选高度里，挑「双手经过的路径」离所有卡片最远的那个；返回最短距离，供调用方确认够远。
 */
function chooseBand(cards: CardPointer[], xNear: number, xFar: number): { y: number; clearance: number } {
  const bands = [0.18, 0.28, 0.38, 0.62, 0.72, 0.82];
  const distanceToPath = (card: CardPointer, y: number): number => {
    const cx = Math.min(Math.max(card.x, xFar), xNear);
    return Math.hypot(card.x - cx, card.y - y);
  };
  let best = { y: 0.5, clearance: -1 };
  for (const y of bands) {
    const clearance = cards.length ? Math.min(...cards.map((card) => distanceToPath(card, y))) : 1;
    if (clearance > best.clearance) best = { y, clearance };
  }
  return best;
}

/**
 * 抓取 → 拖动 → 放回，整段在页面内部按 30Hz 连续注入（中间不留空档：手一停下超过 180ms 就算离开）。
 * 录屏时浏览器要编码画面，主线程偶发卡顿会让追踪中断；所以「捏住不动」要一直保持到真的抓住为止，
 * 没抓住就重新跟着卡片走再试（最多 3 次）。
 */
async function grabAndDrag(
  page: Page,
  cardId: string,
  offset: { x: number; y: number },
): Promise<{ grabbed: boolean; attempts: number; trace: string[] }> {
  const templates = {
    point: makeHandFrame({ pose: 'point', pointer: { x: 0, y: 0 }, jitter: 0 }),
    pinch: makeHandFrame({ pose: 'pinch', pointer: { x: 0, y: 0 }, jitter: 0 }),
    open: makeHandFrame({ pose: 'open', pointer: { x: 0, y: 0 }, jitter: 0 }),
  };
  return page.evaluate(
    (run) =>
      new Promise<{ grabbed: boolean; attempts: number; trace: string[] }>((resolve) => {
        const api = (window as unknown as {
          __aurora: {
            inject: (obs: HandObservation[], at: number) => void;
            cardPointers: () => CardPointer[];
            snapshot: () => AppSnapshot;
          };
        }).__aurora;
        const cardNow = (): CardPointer | undefined => api.cardPointers().find((entry) => entry.id === run.cardId);
        const jitter = (): number => (Math.random() - 0.5) * 0.004;
        const send = (pose: 'point' | 'pinch' | 'open', x: number, y: number): void => {
          api.inject(
            [
              {
                handedness: 'Right',
                handednessScore: 0.95,
                landmarks: run.templates[pose].landmarks.map((point) => ({ x: x + point.x + jitter(), y: y + point.y + jitter(), z: point.z })),
                worldLandmarks: run.templates[pose].worldLandmarks,
              },
            ],
            performance.now(),
          );
        };
        let attempts = 0;
        let grabbedAt: { x: number; y: number } | null = null;
        const sleep = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));
        // 诊断：没抓住时把每一帧的状态带出去，方便查原因
        const trace: string[] = [];
        let frame = 0;
        const note = (phase: string): void => {
          frame++;
          if (frame % 3 !== 0 && phase !== 'attempt') return;
          const state = api.snapshot();
          const card = cardNow();
          const hand = state.handCount;
          trace.push(
            `${Math.round(performance.now())} ${phase} card=${card ? `${card.x.toFixed(3)},${card.y.toFixed(3)},${card.state}` : '-'} ` +
              `pointer=${state.pointer.x.toFixed(3)},${state.pointer.y.toFixed(3)},${state.pointer.active ? 1 : 0}${state.pointer.pinching ? ',pinch' : ''} ` +
              `hands=${hand} hovered=${state.photos.hovered ? 'y' : 'n'} grabbed=${state.photos.grabbed ? 'y' : 'n'} focused=${state.photos.focused ? 'y' : 'n'}`,
          );
        };
        const attempt = async (): Promise<void> => {
          attempts++;
          // 跟着卡片走（指向的手型），稳定后再捏合
          for (let i = 0; i < 16; i++) {
            const card = cardNow();
            if (!card) return;
            send('point', 1 - card.x, card.y);
            note('point');
            await sleep(33);
          }
          // 捏住不动，最多等 2 秒
          const deadline = performance.now() + 2000;
          while (performance.now() < deadline) {
            const card = cardNow();
            if (!card) return;
            if (api.snapshot().photos.grabbed === run.cardId) {
              grabbedAt = { x: card.x, y: card.y };
              return;
            }
            send('pinch', 1 - card.x, card.y);
            note('pinch');
            await sleep(33);
          }
          note('attempt');
        };
        const drag = async (): Promise<void> => {
          const from = grabbedAt!;
          const to = { x: Math.min(0.8, from.x + run.offset.x), y: Math.max(0.2, from.y + run.offset.y) };
          for (let i = 0; i < 40; i++) {
            const k = i / 39;
            send('pinch', 1 - (from.x + (to.x - from.x) * k), from.y + (to.y - from.y) * k);
            await sleep(33);
          }
          for (let i = 0; i < 18; i++) {
            send('pinch', 1 - to.x, to.y);
            await sleep(33);
          }
          // 松开：拇指食指分开，其余手指保持原样（指向的手型）
          for (let i = 0; i < 16; i++) {
            send('point', 1 - to.x, to.y);
            await sleep(33);
          }
        };
        (async () => {
          while (!grabbedAt && attempts < 3) await attempt();
          if (grabbedAt) await drag();
          resolve({ grabbed: grabbedAt !== null, attempts, trace: grabbedAt ? [] : trace });
        })();
      }),
    { cardId, offset, templates: { point: templates.point, pinch: templates.pinch, open: templates.open } },
  );
}

/**
 * 给抓取演示挑一张照片：在画面中部、尽量靠两侧（离树身远，不容易被粒子挡住），并且此刻确实拾取得到。
 * 拾取会跳过被树挡住的卡片，所以「看得见」要用场景自己的拾取结果确认，而不是只看屏幕坐标。
 */
async function chooseGrabTarget(page: Page): Promise<CardPointer | null> {
  return page.evaluate(() => {
    const api = (window as unknown as {
      __aurora: { cardPointers: () => CardPointer[]; app: { photos: { pick: (x: number, y: number) => { id: string } | null } } };
    }).__aurora;
    const middle = api
      .cardPointers()
      .filter((card) => card.state === 'orbit' && card.x > 0.2 && card.x < 0.8 && card.y > 0.25 && card.y < 0.75)
      .map((card) => ({
        card,
        pickable: api.app.photos.pick(card.x * 2 - 1, 1 - card.y * 2)?.id === card.id,
        edge: Math.abs(card.x - 0.5),
      }))
      .sort((a, b) => b.edge - a.edge);
    return (middle.find((entry) => entry.pickable) ?? middle[0])?.card ?? null;
  });
}

test('演示录屏：片头 → 手势（合成关键点）→ 照片 → 缩放 → 旋转 → 聚焦', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('console', (message) => {
    const text = message.text();
    if (message.type() === 'error' && !/Failed to load resource/.test(text)) errors.push(text);
  });
  page.on('pageerror', (error) => errors.push(String(error)));

  /* ① 片头：完整播放 */
  await page.goto(ENTRY);
  await page.waitForFunction(() => Boolean((window as unknown as { __aurora?: unknown }).__aurora), null, { timeout: 30000 });
  await caption(page, '① 片头：星点 → 光带盘旋成树 → 装饰亮起 → 标题成字 → 照片飞出');
  await expect.poll(async () => (await snapshot(page)).intro, { timeout: 40000 }).toBe('done');

  /* ② 首次访问：手势指南 */
  await caption(page, '② 首次访问：片头结束后弹出手势指南（摄像头不会自动启动）');
  const guide = page.getByTestId('guide');
  await expect(guide).toBeVisible({ timeout: 8000 });
  await page.waitForTimeout(1800);
  await page.getByTestId('btn-guide-start').click();
  await expect(guide).toBeHidden();

  /* ③ 粒子圣诞树 */
  await caption(page, '③ 粒子圣诞树（高画质：48,000 颗树粒子 + 6,000 颗光带粒子）');
  await page.waitForTimeout(2600);

  /* ④ 张开手掌 → 星河 */
  await caption(page, '④ 张开手掌 → 粒子散成星河');
  await perform(page, { pose: 'open', steps: 40, from: { x: 0.5, y: 0.5 } });
  await expect.poll(async () => (await snapshot(page)).morph, { timeout: 8000 }).toBeGreaterThan(0.85);
  await page.waitForTimeout(2200);

  /* ⑤ 握拳 → 聚合 */
  await caption(page, '⑤ 握拳 → 星河聚合成圣诞树');
  await perform(page, { pose: 'fist', steps: 40, from: { x: 0.5, y: 0.5 } });
  await expect.poll(async () => (await snapshot(page)).morph, { timeout: 8000 }).toBeLessThan(0.15);
  await page.waitForTimeout(1200);

  /* ⑥ 快速挥手 → 爆发（手掌自然放松：只演示爆发，不同时散成星河） */
  await caption(page, '⑥ 快速挥手 → 定向粒子爆发：聚能 → 高速扩散 → 漂浮 → 重聚');
  const random = rng(11);
  await page.evaluate(
    (frames) =>
      new Promise<void>((resolve) => {
        const api = (window as unknown as { __aurora: { inject: (obs: HandObservation[], at: number) => void } }).__aurora;
        let index = 0;
        const step = (): void => {
          if (index >= frames.length) {
            resolve();
            return;
          }
          api.inject(frames[index++], performance.now());
          window.setTimeout(step, 33);
        };
        step();
      }),
    [
      ...Array.from({ length: 12 }, () => [makeHandFrame({ pose: 'relax', pointer: { x: 0.2, y: 0.5 }, jitter: 0.002, rng: random })]),
      ...Array.from({ length: 6 }, (_, i) => [makeHandFrame({ pose: 'relax', pointer: { x: 0.2 + (i + 1) * 0.12, y: 0.5 }, jitter: 0.002, rng: random })]),
    ],
  );
  await expect.poll(async () => (await snapshot(page)).burstTime, { timeout: 5000 }).toBeGreaterThan(0);
  // 聚能约 1.1 秒、Hold、飞行约 3 秒、重聚：整段放完
  await page.waitForTimeout(8500);
  await expect.poll(async () => (await snapshot(page)).morph, { timeout: 15000 }).toBeLessThan(0.2);

  /* ⑦ 捏合抓取照片 */
  await caption(page, '⑦ 拇指与食指捏合 → 抓取照片并拖动 → 松开放回轨道');
  await page.waitForTimeout(600);
  const target = await chooseGrabTarget(page);
  expect(target, '画面中部应有一张可拾取的照片').toBeTruthy();
  const grab = await grabAndDrag(page, target!.id, { x: 0.16, y: -0.08 });
  for (const line of grab.trace) console.log(`GRAB ${line}`);
  expect(grab.grabbed, `应抓住照片（尝试 ${grab.attempts} 次）`).toBe(true);
  await expect.poll(async () => (await snapshot(page)).photos.grabbed, { timeout: 5000 }).toBeNull();
  await page.waitForTimeout(1500);

  /* ⑧ 双手捏合拉开 / 靠近 → 缩放 */
  await caption(page, '⑧ 双手捏合，拉开 → 放大场景；靠拢 → 缩小');
  // 捏合中的手碰到照片就会把它抓走：先给双手挑一条离所有卡片都远的路径
  const zoomCards = await cardPointers(page);
  const band = chooseBand(zoomCards, 0.36, 0.12);
  expect(band.clearance, '双手捏合的路径应离照片卡片足够远').toBeGreaterThan(0.14);
  const radiusBefore = (await snapshot(page)).rig.radius;
  await performTwoHands(page, Array.from({ length: 18 }, () => 0.14), band.y);
  await performTwoHands(page, Array.from({ length: 28 }, (_, i) => 0.14 + i * 0.009), band.y);
  // 最后一帧刚送入、手还在画面里时取状态（之后停手超过 180ms 手就会离开）
  const zoomed = await snapshot(page);
  // 两只手都在捏合、场景已经放大，而且没有顺带抓到照片
  expect(zoomed.handCount).toBe(2);
  expect(zoomed.pointer.pinching).toBe(true);
  expect(zoomed.rig.radius).toBeLessThan(radiusBefore - 1);
  await page.waitForTimeout(900);
  await performTwoHands(page, Array.from({ length: 26 }, (_, i) => 0.377 - i * 0.008), band.y);
  await page.waitForTimeout(1500);
  const afterZoom = await snapshot(page);
  expect(afterZoom.photos.grabbed).toBeNull();
  expect(afterZoom.morph, '双手捏合缩放不应把树散成星河').toBeLessThan(0.1);

  /* ⑨ 移动手掌 → 旋转 / 倾斜 */
  await caption(page, '⑨ 手掌左右移动 → 旋转场景；上下移动 → 倾斜场景');
  await perform(page, { pose: 'relax', steps: 14, from: { x: 0.3, y: 0.5 } });
  await perform(page, { pose: 'relax', steps: 34, from: { x: 0.3, y: 0.5 }, to: { x: 0.62, y: 0.5 } });
  await page.waitForTimeout(500);
  await perform(page, { pose: 'relax', steps: 14, from: { x: 0.62, y: 0.5 } });
  await perform(page, { pose: 'relax', steps: 26, from: { x: 0.62, y: 0.5 }, to: { x: 0.62, y: 0.3 } });
  await page.waitForTimeout(1600);

  /* ⑩ 鼠标：单击照片聚焦 */
  await caption(page, '⑩ 鼠标备用操作：单击照片 → 聚焦展示；Esc 退出');
  const pick = await chooseGrabTarget(page);
  expect(pick, '画面中部应有一张可点击的照片').toBeTruthy();
  await page.mouse.click(pick!.x * 1600, pick!.y * 900);
  await expect.poll(async () => (await snapshot(page)).photos.focused, { timeout: 5000 }).not.toBeNull();
  await page.waitForTimeout(2600);
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await snapshot(page)).photos.focused, { timeout: 5000 }).toBeNull();

  await caption(page, '演示结束 · 真实摄像头手势请见「真机录像」与验收页 acceptance.html');
  await page.waitForTimeout(2600);
  expect(errors).toEqual([]);
  const video = page.video();
  await page.close();
  console.log(`DEMO_VIDEO=${video ? await video.path() : 'none'}`);
});
