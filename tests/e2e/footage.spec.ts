import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AppSnapshot } from '../../src/app/App';
import type { GestureLabel, HandFrame, Handedness } from '../../src/gesture/types';

/**
 * 真实手部照片 → 真实 MediaPipe 模型 → 本项目的分类器 / 状态机。
 *
 *   npm run e2e:footage
 *
 * 合成手只能证明「管线按设计工作」，证明不了阈值对真实的手也成立。这里用 7 张真实照片
 * （MediaPipe 仓库的测试图片，见 tests/fixtures/real-hands/README.md）顶替摄像头画面：
 * 页面里的 getUserMedia 被换成一块画布的视频流，之后走的是和真实摄像头一模一样的路径——
 * 取流 → video → MediaPipe 推理 → 分类 → 滤波 → 状态机。
 *
 * 这是静态照片（不是连续动作），所以只验证「姿态识别得对不对」，不验证动态手势（挥手、捏合拖动）。
 * 平时跑 `npm run e2e` 时跳过。
 */

test.skip(!process.env.FOOTAGE, '需要显式运行：npm run e2e:footage（或 FOOTAGE=1）');
test.use({ permissions: ['camera'] });

interface Sample {
  file: string;
  /** 照片里实际做的动作 */
  truth: string;
  /** 应当给出的稳定标签（多只手时逐只列出，顺序无关）；null = 只记录不断言 */
  expect: GestureLabel[] | null;
  /**
   * 照片里实际是哪只手（按几何关系人工判读：手背朝镜头、手指向上时拇指在画面左侧的是右手）。
   * null = 无法判读（例如拳头只露出指尖，手心朝上 / 朝下在画面里分不出来）
   */
  truthHands: Handedness[] | null;
}

const OPEN_PAIR: GestureLabel[] = ['open', 'open'];

const SAMPLES: Sample[] = [
  { file: 'fist.jpg', truth: '握拳（只露出指尖，手心朝向无法判读）', expect: ['fist'], truthHands: null },
  { file: 'pointing_up.jpg', truth: '食指向上指（图库照片，可能被镜像过）', expect: ['point'], truthHands: null },
  { file: 'thumb_up.jpg', truth: '竖大拇指（四指收拢）', expect: null, truthHands: null },
  { file: 'victory.jpg', truth: '剪刀手（食指与中指伸出）', expect: null, truthHands: null },
  {
    file: 'woman_hands.jpg',
    truth: '两只手抬起：下面一只五指张开；上面一只四指伸出、拇指折向食指（不算完全张开）',
    expect: ['open', 'none'],
    truthHands: null,
  },
  // 下面两张来自手部检测器的测试集：文件名标明画面里是哪只手，每张都是同侧的两只手（手背朝镜头）
  { file: 'right_hands.jpg', truth: '两只右手，五指张开，手背朝镜头', expect: OPEN_PAIR, truthHands: ['Right', 'Right'] },
  { file: 'left_hands.jpg', truth: '两只左手，五指张开，手背朝镜头', expect: OPEN_PAIR, truthHands: ['Left', 'Left'] },
];

const ENTRY = '/?skipIntro&q=medium';

const snapshot = (page: Page): Promise<AppSnapshot> =>
  page.evaluate(() => (window as unknown as { __aurora: { snapshot: () => AppSnapshot } }).__aurora.snapshot());

/** 控制器当前输出的一只手（比快照多：张开程度、捏合强度、置信度），外加拇指—食指距离比 */
type HandSummary = Omit<HandFrame, 'landmarks'> & { thumbIndexGap: number };

/** 直接读控制器当前输出的完整手部状态 */
const handsNow = (page: Page): Promise<Array<HandSummary | null>> =>
  page.evaluate(() => {
    const app = (window as unknown as { __aurora: { app: { session: { controller: { output: { hands: Array<unknown> } } } } | null } }).__aurora.app;
    const hands = app.session?.controller.output.hands ?? [];
    return hands.map((raw) => {
      const hand = raw as HandFrame;
      if (!hand) return null;
      const tip = (index: number): { x: number; y: number } => hand.landmarks[index];
      const thumb = tip(4);
      const index = tip(8);
      const wrist = tip(0);
      const middle = tip(9);
      // 拇指尖与食指尖的距离，按「腕到中指根」的手掌尺寸归一化（与捏合判据同一量纲）
      const size = Math.hypot(middle.x - wrist.x, middle.y - wrist.y) || 1;
      const { landmarks: _landmarks, ...rest } = hand;
      void _landmarks;
      return { ...rest, thumbIndexGap: Math.hypot(index.x - thumb.x, index.y - thumb.y) / size };
    });
  });

test('真实手部照片过真实模型：分类结果与照片里的动作一致', async ({ page }) => {
  test.setTimeout(120_000);
  /** FOOTAGE_RECORD=1：只打印每张照片的识别结果，不做断言（用来查看真实数据） */
  const recordOnly = process.env.FOOTAGE_RECORD === '1';
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  const photos = SAMPLES.map((sample) => ({
    name: sample.file,
    data: readFileSync(fileURLToPath(new URL(`../fixtures/real-hands/${sample.file}`, import.meta.url))).toString('base64'),
  }));

  // 用一块 640×480 的画布顶替摄像头：画面是当前选中的照片（等比完整放入，四周留深色边）。
  // 画布每 33ms 重绘一次并挪动角落里的一个小方块——静态画布不会产生新的视频帧，
  // 识别会话（正确地）只在画面时间变化时才推理。
  await page.addInitScript((list) => {
    type Photo = { name: string; data: string };
    const photos = list as Photo[];
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const context = canvas.getContext('2d')!;
    const images = new Map<string, HTMLImageElement>();
    let current = 0;
    let tick = 0;
    const draw = (): void => {
      const photo = photos[current];
      context.fillStyle = '#303038';
      context.fillRect(0, 0, canvas.width, canvas.height);
      const image = photo ? images.get(photo.name) : undefined;
      if (image?.complete && image.naturalWidth > 0) {
        const scale = Math.min(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
        const width = image.naturalWidth * scale;
        const height = image.naturalHeight * scale;
        context.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
      }
      // 角落里的小方块每帧挪动 1 像素：保证每一帧都与上一帧不同
      context.fillStyle = '#808080';
      context.fillRect(620 + (tick++ % 8), 460, 4, 4);
    };
    for (const photo of photos) {
      const image = new Image();
      image.src = `data:image/jpeg;base64,${photo.data}`;
      images.set(photo.name, image);
    }
    draw();
    window.setInterval(draw, 33);
    const stream = canvas.captureStream(30);
    const media = navigator.mediaDevices;
    media.getUserMedia = (async () => stream) as typeof media.getUserMedia;
    media.enumerateDevices = (async () => [
      { deviceId: 'footage', groupId: 'footage', kind: 'videoinput', label: 'Footage (真实照片回放)', toJSON: () => ({}) },
    ]) as typeof media.enumerateDevices;
    (window as unknown as { __footage: { show: (index: number) => void } }).__footage = {
      /** index < 0：空白画面（没有手），用来让上一张照片的追踪轨迹彻底结束 */
      show: (index: number) => {
        current = index;
        draw();
      },
    };
  }, photos);

  await page.goto(ENTRY);
  await page.waitForFunction(() => Boolean((window as unknown as { __aurora?: unknown }).__aurora), null, { timeout: 30000 });
  await expect.poll(async () => (await snapshot(page)).intro, { timeout: 20000 }).toBe('done');
  const guide = page.getByTestId('guide');
  if (await guide.isVisible()) {
    await page.getByTestId('btn-guide-start').click();
    await expect(guide).toBeHidden();
  }

  const show = (index: number): Promise<void> =>
    page.evaluate((i) => (window as unknown as { __footage: { show: (i: number) => void } }).__footage.show(i), index);

  await page.getByTestId('btn-camera').click();
  await expect.poll(async () => (await snapshot(page)).camera, { timeout: 20000 }).toBe('streaming');
  // 真实模型 + 首帧预热（着色器编译）
  await expect.poll(async () => (await snapshot(page)).tracker, { timeout: 45000 }).toMatch(/^(searching|tracking)$/);

  const results: Array<Record<string, unknown>> = [];
  for (const [index, sample] of SAMPLES.entries()) {
    // 先切到空白画面，等手被判定离开：左右手标签是按轨迹投票的，不能让上一张照片的轨迹带到下一张
    await show(-1);
    await expect.poll(async () => (await snapshot(page)).handCount, { timeout: 5000 }).toBe(0);
    await show(index);
    // 等结果稳定：连续 700ms 读到同一组（手别、标签、是否捏合）为止（最多 5 秒）
    const deadline = Date.now() + 5000;
    let stableSince = Date.now();
    let lastKey = '';
    let hands: Array<HandSummary | null> = [];
    while (Date.now() < deadline) {
      await page.waitForTimeout(100);
      hands = await handsNow(page);
      const key = JSON.stringify(hands.map((hand) => (hand ? [hand.hand, hand.gesture, hand.pinching] : null)));
      if (key !== lastKey) {
        lastKey = key;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= 700) break;
    }
    const found = hands.filter((hand): hand is HandSummary => hand !== null);
    const record = {
      photo: sample.file,
      truth: sample.truth,
      expect: sample.expect,
      hands: found.map((hand) => ({
        hand: hand.hand,
        gesture: hand.gesture,
        pinching: hand.pinching,
        openness: Number(hand.openness.toFixed(3)),
        pinch: Number(hand.pinch.toFixed(3)),
        thumbIndexGap: Number(hand.thumbIndexGap.toFixed(3)),
        confidence: Number(hand.confidence.toFixed(3)),
        // 指针位置是镜像后的屏幕坐标（x 向右为正）
        pointer: [Number(hand.x.toFixed(3)), Number(hand.y.toFixed(3))],
      })),
    };
    results.push(record);
    if (sample.expect === null || recordOnly) continue;

    expect(found.length, `${sample.file} 应识别到 ${sample.expect.length} 只手`).toBe(sample.expect.length);
    // 静态照片里没有任何捏合动作：任何一只手都不应进入捏合（握拳时拇指尖本来就很靠近食指尖）
    expect(found.every((hand) => !hand.pinching), `${sample.file} 不应判定为捏合`).toBe(true);
    expect(found.map((hand) => hand.gesture).sort(), `${sample.file}（${sample.truth}）的标签`).toStrictEqual([...sample.expect].sort());
    // 左右手：模型直接吃未镜像的画面，输出就应当是照片里那只真实的手（界面上的「右手」才真的是用户的右手）
    if (sample.truthHands !== null) {
      expect(found.map((hand) => hand.hand).sort(), `${sample.file} 的左右手`).toStrictEqual([...sample.truthHands].sort());
    }
  }

  expect(errors).toEqual([]);
  console.log(JSON.stringify({ delegate: (await snapshot(page)).delegate, recordOnly, results }));
});
