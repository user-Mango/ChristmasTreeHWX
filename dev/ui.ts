// 界面预览页：不依赖三维场景，用 URL 参数切换各种状态。
//   ?state=idle|loading|searching|tracking|denied|unavailable|focused|guide|intro
import '../src/app.css';
import type { HandFrame } from '../src/gesture/types';
import { createUI } from '../src/ui/UI';
import type { UiState } from '../src/ui/types';

const state = new URLSearchParams(location.search).get('state') ?? 'idle';
const root = document.getElementById('ui-root') as HTMLElement;
// 只有 guide 状态才弹引导，其余状态视为已经看过
if (state !== 'guide') sessionStorage.setItem('aurora.guideSeen', '1');

const log: string[] = [];
const actions = new Proxy(
  {},
  {
    get: (_target, name: string) => (...args: unknown[]) => {
      log.push(`${name}(${args.map((a) => (typeof a === 'object' ? '[obj]' : String(a))).join(', ')})`);
      (window as unknown as { __actions: string[] }).__actions = log;
    },
  },
) as never;

const ui = createUI(root, actions);

const base: Partial<UiState> = {
  camera: 'idle',
  tracker: 'off',
  intro: 'done',
  tier: 'high',
  qualityMode: 'auto',
  fps: 60,
  morph: 0,
  delegate: null,
  inferenceFps: 0,
};

/** 合成一只张开、一只捏合的手，用来验证骨骼绘制 */
function syntheticHands(time: number): [HandFrame, HandFrame] {
  const hand = (side: 'Left' | 'Right', cx: number, cy: number, pinching: boolean): HandFrame => {
    const s = 0.075;
    const wobble = Math.sin(time * 3 + cx * 9) * 0.004;
    // 极简 21 点：腕、四指（根 / 中 / 末 / 尖）、拇指
    const pts: Array<[number, number]> = [
      [0, 0.9],
      [-0.55, 0.62],
      [-0.85, 0.36],
      [-1.0, 0.16],
      [-1.08, 0.02],
      [-0.34, 0.42],
      [-0.4, 0.16],
      [-0.42, -0.02],
      [-0.42, -0.14],
      [-0.06, 0.44],
      [-0.08, 0.14],
      [-0.09, -0.06],
      [-0.09, -0.2],
      [0.22, 0.4],
      [0.24, 0.14],
      [0.25, -0.04],
      [0.26, -0.16],
      [0.48, 0.34],
      [0.56, 0.14],
      [0.6, 0.0],
      [0.62, -0.1],
    ];
    if (pinching) {
      // 捏合：食指弯向拇指尖
      pts[6] = [-0.62, 0.24];
      pts[7] = [-0.84, 0.14];
      pts[8] = [-1.02, 0.05];
      pts[10] = [-0.06, 0.2];
      pts[11] = [-0.04, 0.04];
      pts[12] = [0.0, -0.06];
      pts[14] = [0.24, 0.2];
      pts[15] = [0.26, 0.06];
      pts[16] = [0.28, -0.02];
      pts[18] = [0.56, 0.2];
      pts[19] = [0.6, 0.1];
      pts[20] = [0.62, 0.04];
    }
    const dir = side === 'Left' ? 1 : -1;
    const landmarks = pts.map(([x, y], i) => ({
      x: cx + dir * x * s + (i === 0 ? 0 : wobble * (i % 3)),
      y: cy + (y - 0.45) * s + wobble,
    }));
    const pointer = { x: (landmarks[4].x + landmarks[8].x) / 2, y: (landmarks[4].y + landmarks[8].y) / 2 };
    return {
      id: side === 'Left' ? 1 : 2,
      hand: side,
      gesture: pinching ? 'pinch' : 'open',
      x: pointer.x,
      y: pointer.y,
      vx: wobble,
      vy: 0,
      speed: Math.abs(wobble),
      openness: pinching ? 0.3 : 0.95,
      pinch: pinching ? 0.9 : 0.1,
      pinching,
      landmarks,
      confidence: 0.96,
    };
  };
  return [hand('Left', 0.3, 0.5, false), hand('Right', 0.7, 0.5, true)];
}

function apply(name: string): Partial<UiState> {
  switch (name) {
    case 'loading':
      return { camera: 'streaming', tracker: 'loading' };
    case 'searching':
      return { camera: 'streaming', tracker: 'searching', delegate: 'GPU', inferenceFps: 27 };
    case 'tracking':
      return {
        camera: 'streaming',
        tracker: 'tracking',
        gesture: 'open',
        gestureText: '左手 · 张开手掌',
        handCount: 2,
        morph: 0.82,
        morphTarget: 0.95,
        delegate: 'GPU',
        inferenceFps: 28,
        musicOn: true,
      };
    case 'denied':
      return { camera: 'denied', cameraMessage: '摄像头权限被拒绝' };
    case 'unavailable':
      return { camera: 'unavailable', cameraMessage: '未找到可用的摄像头设备' };
    case 'focused':
      return { camera: 'streaming', tracker: 'tracking', gestureText: '双手 · 捏合', handCount: 2, focused: true, morph: 0.2 };
    case 'guide':
      return {};
    case 'intro':
      return { intro: 'playing', tier: 'medium', fps: 44 };
    default:
      return {};
  }
}

ui.update({ ...base, ...apply(state), gestureText: state === 'tracking' ? '左手 · 张开手掌' : undefined });

// tracking / focused 状态下周期性送入合成的手部关键点，验证骨骼绘制
if (state === 'tracking' || state === 'focused') {
  const start = performance.now();
  const tick = (): void => {
    ui.setHands(syntheticHands((performance.now() - start) / 1000));
    requestAnimationFrame(tick);
  };
  tick();
}
