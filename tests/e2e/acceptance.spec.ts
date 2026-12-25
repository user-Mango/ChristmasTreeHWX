import { expect, test, type Page } from '@playwright/test';
import { GestureController } from '../../src/gesture/GestureController';
import type { GestureOutput } from '../../src/gesture/types';
import { ACCEPTANCE_GESTURES, type AcceptanceReport } from '../../src/tools/AcceptanceRunner';
import { createMemory, expertFrames, idleFrames } from './helpers/expert';

/**
 * 手势验收页的端到端测试：对生产构建产物跑真实的 Chromium。
 *
 * 页面里的识别链路与主应用相同，但这里没有摄像头：合成手先在测试进程里过真实的
 * GestureController，再把输出通过页面的调试接口喂给验收器——与真实摄像头的输出走同一条路径。
 */

const ENTRY = '/acceptance.html';
const STEP = 33;

interface PageState {
  phase: string;
  spec: string | null;
  prompt: string;
  done: number;
  blocked: string[];
  report: AcceptanceReport | null;
}

declare global {
  interface Window {
    __acceptance: {
      startRun(repetitions: number): void;
      feed(output: GestureOutput, at?: number): void;
      state(): PageState;
    };
  }
}

async function open(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(ENTRY);
  await page.waitForFunction(() => Boolean(window.__acceptance), null, { timeout: 30000 });
  return errors;
}

/**
 * 用一个脚本化测试者驱动页面跑完一轮验收。
 * 测试者根据上一帧的页面状态决定这一帧的动作（慢一拍反应，对秒级的判定窗口没有影响）。
 */
async function drive(page: Page, performer: 'expert' | 'idle', repetitions: number, maxFrames: number): Promise<PageState> {
  await page.evaluate((count) => window.__acceptance.startRun(count), repetitions);
  const pipeline = new GestureController();
  const memory = createMemory(performer === 'expert' ? 404 : 505);
  let now = (await page.evaluate(() => performance.now())) + 500;
  let view = await page.evaluate(() => window.__acceptance.state());
  for (let frame = 0; frame < maxFrames && view.phase !== 'done'; frame++) {
    const spec = ACCEPTANCE_GESTURES.find((entry) => entry.id === view.spec) ?? null;
    const observations = performer === 'expert' ? expertFrames(spec, view, memory) : idleFrames(memory);
    const output = pipeline.update(observations, now);
    view = await page.evaluate(
      ({ output, at }) => {
        window.__acceptance.feed(output, at);
        return window.__acceptance.state();
      },
      { output, at: now },
    );
    now += STEP;
  }
  return view;
}

test.describe('手势验收页', () => {
  test('页面加载无报错，摄像头不会自动启动，并带有内容安全策略', async ({ page }) => {
    // getUserMedia 一旦被调用就记下来：验收页必须等用户点击才打开摄像头
    await page.addInitScript(() => {
      const counter = { calls: 0 };
      (window as unknown as { __gumCalls: typeof counter }).__gumCalls = counter;
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = ((constraints: MediaStreamConstraints) => {
        counter.calls++;
        return original(constraints);
      }) as typeof navigator.mediaDevices.getUserMedia;
    });
    const errors = await open(page);
    await page.waitForTimeout(800);
    expect(errors).toEqual([]);
    await expect(page.getByTestId('acc-camera')).toHaveText('摄像头未开启');
    await expect(page.getByTestId('acc-tracker')).toHaveText('识别器：关闭');
    await expect(page.getByTestId('acc-run')).toBeDisabled();
    await expect(page.getByTestId('acc-start-camera')).toBeEnabled();
    expect(await page.evaluate(() => (window as unknown as { __gumCalls: { calls: number } }).__gumCalls.calls)).toBe(0);
    // 列出全部手势
    for (const spec of ACCEPTANCE_GESTURES) await expect(page.getByTestId(`acc-item-${spec.id}`)).toBeVisible();
    const policy = await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '');
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("connect-src 'self'");
  });

  test('网络守卫在生产构建里生效：发往外部的请求被拦截并留下记录', async ({ page }) => {
    await open(page);
    const outcome = await page.evaluate(() =>
      fetch('https://example.invalid/telemetry-ping')
        .then(() => 'resolved')
        .catch((error: Error) => `rejected: ${error.message}`),
    );
    expect(outcome).toContain('rejected');
    const state = await page.evaluate(() => window.__acceptance.state());
    expect(state.blocked).toEqual(['https://example.invalid/telemetry-ping']);
    await expect(page.getByTestId('acc-guard')).toHaveText('已拦截外部请求：1');
  });

  test('照提示做对动作 → 页面给出通过的报告', async ({ page }) => {
    const errors = await open(page);
    const view = await drive(page, 'expert', 5, 3000);
    expect(view.phase).toBe('done');
    const report = view.report;
    expect(report).not.toBeNull();
    expect(report!.complete).toBe(true);
    expect(report!.total).toBe(ACCEPTANCE_GESTURES.length * 5);
    expect(report!.success).toBe(report!.total);
    expect(report!.passed).toBe(true);
    for (const gesture of report!.gestures) {
      expect(gesture.success, gesture.id).toBe(gesture.total);
      expect(gesture.medianLatencyMs, gesture.id).not.toBeNull();
    }
    await expect(page.getByTestId('acc-verdict')).toContainText('通过');
    await expect(page.getByTestId('acc-verdict')).toContainText('总成功率 100.0%');
    await expect(page.locator('#report-table tbody tr')).toHaveCount(ACCEPTANCE_GESTURES.length);
    // 报告里没有任何一次尝试被省略
    expect(report!.trials.length).toBe(report!.total);
    expect(errors).toEqual([]);
  });

  test('不做动作再终止 → 报告如实写「未完成」，不会显示通过', async ({ page }) => {
    await open(page);
    const view = await drive(page, 'idle', 1, 260);
    // 一直举着张开的手：握拳一项超时后，卡在「张开」一项的起始状态（要求先握拳）
    expect(view.phase).toBe('ready');
    expect(view.spec).toBe('open');
    await page.getByTestId('acc-abort').click();
    const final = await page.evaluate(() => window.__acceptance.state());
    expect(final.phase).toBe('done');
    expect(final.report!.complete).toBe(false);
    expect(final.report!.passed).toBe(false);
    expect(final.report!.total).toBe(1);
    expect(final.report!.gestures[0].timeouts).toBe(1);
    await expect(page.getByTestId('acc-verdict')).toContainText('未完成');
    await expect(page.getByTestId('acc-verdict')).not.toContainText('通过：');
  });
});
