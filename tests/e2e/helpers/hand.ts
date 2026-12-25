/**
 * 参数化合成手（正向运动学）：用关节角度生成 MediaPipe 约定的 21 个关键点。
 * 供端到端测试在没有摄像头的情况下把手势「喂」进真实的手势识别管线。
 *
 * 坐标约定（与 MediaPipe 一致）：
 *   0 腕 · 1-4 拇指（CMC, MCP, IP, TIP）· 5-8 食指 · 9-12 中指 · 13-16 无名指 · 17-20 小指
 *   每根手指依次为 MCP、PIP、DIP、TIP。
 *
 * 手掌局部坐标（单位：掌长 L = 腕到中指根）：手指指向 +y，桡侧（拇指一侧）+x，掌心朝 +z。
 */

import type { HandObservation, Handedness, Landmark } from '../../../src/gesture/types';

type Vec3 = [number, number, number];

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const dist = (a: Vec3, b: Vec3): number => len([a[0] - b[0], a[1] - b[1], a[2] - b[2]]);
const rad = (deg: number): number => (deg * Math.PI) / 180;

/** 绕 x 轴旋转（手指屈曲方向：y → z） */
const rotX = (v: Vec3, deg: number): Vec3 => {
  const c = Math.cos(rad(deg));
  const s = Math.sin(rad(deg));
  return [v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c];
};
/** 绕 z 轴旋转（手指张开方向：x → y） */
const rotZ = (v: Vec3, deg: number): Vec3 => {
  const c = Math.cos(rad(deg));
  const s = Math.sin(rad(deg));
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]];
};

/**
 * 拇指三节骨的方向：α 为在手掌平面内的方位角（从 +x 转向 +y），β 为抬离手掌平面朝掌心一侧（+z）的仰角。
 * 拇指没有单一的「屈曲轴」（腕掌关节是鞍状关节，能对掌），所以直接给出每节骨的朝向，
 * 关节内角由相邻两节的夹角得到。
 */
const thumbDir = (alpha: number, beta: number): Vec3 => [Math.cos(rad(alpha)) * Math.cos(rad(beta)), Math.sin(rad(alpha)) * Math.cos(rad(beta)), Math.sin(rad(beta))];

// 掌骨根（MCP）相对手腕的位置，单位为「掌长 L = 腕到中指根」
const MCP: Vec3[] = [
  [0.2, 0.92, 0.02],
  [0.05, 0.98, 0.02],
  [-0.1, 0.93, 0.01],
  [-0.25, 0.8, 0.02],
];
// 三节指骨长度（近节 / 中节 / 远节）
const PHALANX: Vec3[] = [
  [0.42, 0.25, 0.17],
  [0.48, 0.28, 0.19],
  [0.44, 0.26, 0.18],
  [0.33, 0.19, 0.15],
];
// 各指张开角
const SPREAD = [9, 1, -7, -18];
const THUMB = { cmc: [0.3, 0.28, 0.06] as Vec3, meta: 0.42, prox: 0.34, dist: 0.27 };

export type HandPose = 'open' | 'fist' | 'pinch' | 'point' | 'relax';

/** 确定性随机数（Park–Miller）：让合成手序列可复现 */
export function seededRandom(seed: number): () => number {
  let state = seed % 2147483647 || 1;
  return () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };
}

export interface HandFrameOptions {
  pose: HandPose;
  /** 指针（拇指尖与食指尖中点）在画面中的归一化位置，原点左上 */
  pointer?: { x: number; y: number };
  /** 腕到中指根在画面中的归一化长度 */
  size?: number;
  handedness?: Handedness;
  /** 手掌整体绕 z 轴旋转（度） */
  roll?: number;
  /** 高斯抖动标准差（归一化单位） */
  jitter?: number;
  /** 随机数生成器 */
  rng?: () => number;
}

/** 每根手指的屈曲度 0..1（0 伸直，1 完全握紧）与拇指三节骨的朝向 */
interface JointPose {
  curl: [number, number, number, number];
  /** [腕掌骨 α, 腕掌骨 β, 近节 α, 近节 β, 远节 α, 远节 β]（度） */
  thumb: [number, number, number, number, number, number];
}

const POSES: Record<HandPose, JointPose> = {
  // 五指伸直张开，拇指自然外展
  open: { curl: [-0.08, -0.08, -0.08, -0.06], thumb: [40, 12, 42, 14, 44, 16] },
  // 手指半屈、拇指放松（日常的「自然张开」手型）
  relax: { curl: [0.3, 0.32, 0.34, 0.36], thumb: [36, 16, 52, 26, 70, 34] },
  // 四指握紧，拇指横搭在食指与中指前方
  fist: { curl: [1, 1, 1, 0.95], thumb: [75, 15, 125, 40, 160, 45] },
  // 只有食指伸直，拇指搭在收拢的手指上
  point: { curl: [0, 0.95, 1, 0.95], thumb: [70, 18, 120, 42, 158, 48] },
  // 食指半屈、拇指抬起去够食指尖；拇指朝向在生成时按食指尖位置求解，这里只是初值
  pinch: { curl: [0.58, 1, 1, 0.98], thumb: [100, 35, 100, 35, 100, 35] },
};

/** 生成手部局部坐标（单位：掌长 L） */
function chain(pose: JointPose): Landmark[] {
  const points: Vec3[] = [[0, 0, 0]];
  // 拇指
  const t = pose.thumb;
  const mcp = add(THUMB.cmc, scale(thumbDir(t[0], t[1]), THUMB.meta));
  const ip = add(mcp, scale(thumbDir(t[2], t[3]), THUMB.prox));
  const tip = add(ip, scale(thumbDir(t[4], t[5]), THUMB.dist));
  points.push(THUMB.cmc, mcp, ip, tip);
  // 四指
  for (let f = 0; f < 4; f++) {
    const c = pose.curl[f];
    const base = rotX(rotZ([0, 1, 0], SPREAD[f]), c * 82);
    const p1 = add(MCP[f], scale(base, PHALANX[f][0]));
    const d1 = rotX(base, c * 102);
    const p2 = add(p1, scale(d1, PHALANX[f][1]));
    const d2 = rotX(d1, c * 72);
    const p3 = add(p2, scale(d2, PHALANX[f][2]));
    points.push(MCP[f], p1, p2, p3);
  }
  return points.map((p) => ({ x: p[0], y: p[1], z: p[2] }));
}

const thumbTip = (thumb: JointPose['thumb']): Vec3 =>
  add(add(THUMB.cmc, scale(thumbDir(thumb[0], thumb[1]), THUMB.meta)), add(scale(thumbDir(thumb[2], thumb[3]), THUMB.prox), scale(thumbDir(thumb[4], thumb[5]), THUMB.dist)));

/**
 * 求解拇指三节骨的朝向，让拇指尖尽量贴近目标点（捏合时目标就是食指尖）。
 * 由粗到细三次网格搜索：10° → 3° → 1°。
 */
function solveThumb(target: Vec3): JointPose['thumb'] {
  // 腕掌骨外展 + 对掌，掌指 / 指间只做小幅屈曲——真实捏合时拇指是「抬起来迎向食指」而不是蜷起来
  const ranges: [number, number][] = [
    [60, 125],
    [15, 75],
    [55, 135],
    [10, 75],
    [45, 145],
    [10, 75],
  ];
  let best: [number, number, number, number, number, number] = [100, 35, 100, 35, 100, 35];
  let step = 10;
  for (let pass = 0; pass < 3; pass++) {
    let bestDist = dist(thumbTip(best), target);
    const span = step * 1.5;
    for (let a = 0; a < 6; a++) ranges[a] = [Math.max(ranges[a][0], best[a] - span), Math.min(ranges[a][1], best[a] + span)];
    const counts = ranges.map(([lo, hi]) => Math.floor((hi - lo) / step));
    const index = [0, 0, 0, 0, 0, 0];
    for (;;) {
      const candidate = index.map((value, a) => ranges[a][0] + value * step) as [number, number, number, number, number, number];
      const d = dist(thumbTip(candidate), target);
      if (d < bestDist) {
        bestDist = d;
        best = candidate;
      }
      // 六维网格遍历
      let axis = 5;
      while (axis >= 0) {
        if (index[axis] < counts[axis]) {
          index[axis]++;
          break;
        }
        index[axis] = 0;
        axis--;
      }
      if (axis < 0) break;
    }
    step = pass === 0 ? 3 : 1;
  }
  return best;
}

/** 生成一帧手部观测 */
export function makeHandFrame(options: HandFrameOptions): HandObservation {
  const { pose } = options;
  const size = options.size ?? 0.1;
  const pointer = options.pointer ?? { x: 0.5, y: 0.5 };
  const roll = options.roll ?? 0;
  const jitter = options.jitter ?? 0;
  const rng = options.rng ?? Math.random;
  let joint = POSES[pose];
  if (pose === 'pinch') {
    const solved = solveThumb([chain(joint)[8].x, chain(joint)[8].y, chain(joint)[8].z]);
    joint = { curl: joint.curl, thumb: solved };
    POSES.pinch = joint;
  }
  let local = chain(joint);

  // 整体绕 z 轴旋转（手掌平面内）
  if (roll !== 0) {
    local = local.map((p) => {
      const v = rotZ([p.x, p.y, p.z], roll);
      return { x: v[0], y: v[1], z: v[2] };
    });
  }

  // 让指针落在指定位置：以拇指尖与食指尖中点为锚
  const anchor: Vec3 = [
    (local[4].x + local[8].x) / 2,
    (local[4].y + local[8].y) / 2,
    (local[4].z + local[8].z) / 2,
  ];
  const gauss = (): number => {
    let u = 0;
    let v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  // worldLandmarks 以米为单位，手在画面中的大小只影响归一化坐标
  const world: Landmark[] = local.map((p) => ({
    x: (p.x - anchor[0]) * 0.09,
    y: (p.y - anchor[1]) * 0.09,
    z: (p.z - anchor[2]) * 0.09,
  }));
  const landmarks: Landmark[] = local.map((p) => ({
    // 画面 y 轴向下
    x: pointer.x + (p.x - anchor[0]) * size + gauss() * jitter,
    y: pointer.y - (p.y - anchor[1]) * size + gauss() * jitter,
    z: (p.z - anchor[2]) * size,
  }));

  return {
    handedness: options.handedness ?? 'Right',
    handednessScore: 0.95,
    landmarks,
    worldLandmarks: world,
  };
}
