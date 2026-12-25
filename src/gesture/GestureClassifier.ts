/**
 * 手势分类（纯函数）：21 个关键点 → 手势标签与连续量。
 *
 * 设计要点：
 *  - 尺度无关：所有距离都除以手尺度 s = |腕(0) → 中指根(9)|；
 *  - 旋转无关：伸直度用关节内角（PIP 内角），不依赖任何坐标轴方向；
 *  - 优先用 worldLandmarks 的真实三维角度；缺失时退回归一化坐标（需按画面宽高比把 x、z 拉回同一尺度）。
 *
 * 这里只做「单帧几何」，不含任何时间滤波 / 迟滞——去抖是 GestureStateMachine 的职责，
 * 这样同一个函数既能被在线追踪调用，也能被测试直接断言。
 */
import type { GestureLabel, HandObservation, Landmark } from './types';
import { clamp01, smoothstep } from '../core/math';

type Vec3 = Landmark;

/** 四指的根部关键点序号：食指 5、中指 9、无名指 13、小指 17 */
const FINGER_BASE = [5, 9, 13, 17] as const;
const RAD_TO_DEG = 180 / Math.PI;

export interface ClassifierThresholds {
  /** PIP 内角大于它（度）视为伸直。180° = 完全伸直，握拳约 85° */
  straightAngleDeg: number;
  /** 连续伸直度的映射区间（度）：clamp((PIP 内角 - min) / (max - min)) */
  extensionMinDeg: number;
  extensionMaxDeg: number;
  /** 伸直还要求指尖比 PIP 离手腕更远（倍数），排除手指朝向镜头造成的「假伸直」 */
  tipOverPipRatio: number;
  /** 拇指：掌指与指间两个内角中较小者高于它视为伸直（度） */
  thumbStraightDeg: number;
  /** 拇指伸展度的映射区间（度），同样取两个内角的较小者 */
  thumbMinDeg: number;
  thumbMaxDeg: number;
  /** 拇指在 openness 里的权重（四指各为 1） */
  thumbWeight: number;
  /**
   * 「食指伸出」的两条距离判据（都相对于手尺度 s）：食指尖到掌心 ≥ indexOutPalmRatio，
   * 且到腕 ≥ indexOutWristRatio。用来区分捏合与握拳——握拳时指尖缩回掌心，捏合时食指是半伸的。
   *
   * 不能只看「食指尖离掌心超过 0.6·s」：蜷着的手指指尖本来就离掌心约 0.6·s，拳头一松就判真。
   * 松拳途中拇指尖会扫过食指尖，那几帧「像捏合」。对 600 种随机握拳姿态做松开过渡的统计：
   * 0.6 的判据下有 443 种出现捏合形态、最长持续整个过渡的一半——等于每次慢慢松拳都会闪一次假捏合。
   * 标定成 0.70 / 1.18 之后：真捏合样本（1500 个 × 两种噪声）全部通过；
   * 过渡形态只剩 57 种出现过、最长 7 步（按 1 秒的过渡算约 2 帧），剩下的交给时间上的确认（见捏合去抖）。
   */
  indexOutPalmRatio: number;
  indexOutWristRatio: number;
  /**
   * 捏合：d / s 低于它进入，高于它退出（迟滞带）。
   * 标定依据（合成手，s = 腕 → 中指根）：指腹相贴的捏合 0.03 ~ 0.17（两指贴合时两个关键点并不重合）、
   * **轻捏（两指间留一点空隙，最常见的真实捏法）0.18 ~ 0.30**、张开→握拳的过渡路径 ≥ 0.25
   * 但「食指伸出时的最小 d/s」实测 0.615、握拳 0.33 ~ 0.5、张开约 1.3。
   * 早期进入 0.20 / 退出 0.30 只认「两指几乎贴死」的捏法，轻捏永远进不了捏合态（用户实测反馈）；
   * 放宽到进入 0.30 / 退出 0.40 后轻捏稳稳落在带内。握拳不会误吸进来：捏合还要求食指伸出
   * （indexOut），握拳时食指尖缩回掌心，这道独立的防线先挡住它。
   */
  pinchEnterRatio: number;
  pinchExitRatio: number;
  /** 捏合连续量：d / s 不高于 full 时为 1，不低于 zero 时为 0 */
  pinchFullRatio: number;
  pinchZeroRatio: number;
  /** 握拳：openness 低于它进入，高于它退出 */
  fistEnter: number;
  fistExit: number;
  /** 张开：openness 高于它进入，低于它退出 */
  openEnter: number;
  openExit: number;
  /** 张开至少要有几根手指伸直 */
  openMinFingers: number;
}

export const DEFAULT_CLASSIFIER_THRESHOLDS: ClassifierThresholds = {
  straightAngleDeg: 150,
  extensionMinDeg: 105,
  extensionMaxDeg: 160,
  tipOverPipRatio: 1.15,
  thumbStraightDeg: 145,
  thumbMinDeg: 115,
  thumbMaxDeg: 155,
  thumbWeight: 1,
  indexOutPalmRatio: 0.7,
  indexOutWristRatio: 1.18,
  pinchEnterRatio: 0.3,
  pinchExitRatio: 0.4,
  pinchFullRatio: 0.22,
  pinchZeroRatio: 0.5,
  fistEnter: 0.18,
  fistExit: 0.32,
  openEnter: 0.72,
  openExit: 0.58,
  openMinFingers: 3,
};

/** 单帧几何特征。除 confidence 外全部由关键点直接算出，不含时间信息 */
export interface HandFeatures {
  gesture: GestureLabel;
  openness: number;
  pinch: number;
  /** 检测分 × 关键点合理度，0..1；低于门槛的帧不参与投票 */
  confidence: number;
  /** 不套用捏合规则时的姿态标签（捏合状态由 PinchDetector 单独维护，这里保留底层手型） */
  shape: GestureLabel;
  /** 拇指尖与食指尖的距离 / 手尺度 s */
  pinchRatio: number;
  /** 食指 / 中指 / 无名指 / 小指的伸直度 0..1 */
  fingerExtension: readonly [number, number, number, number];
  /** 每根手指是否伸直（PIP 内角 + 指尖离腕距离两项判据） */
  straight: readonly [boolean, boolean, boolean, boolean];
  straightCount: number;
  indexStraight: boolean;
  thumbExtension: number;
  thumbStraight: boolean;
  /** 食指伸出（指尖离掌心和手腕都足够远）：区分捏合与「松拳途中拇指扫过食指尖」的关键 */
  indexOut: boolean;
  /** 关键点几何合理度 0..1（骨长比例等），用来压低误检帧的置信度 */
  plausibility: number;
  /** 手尺度 s，单位与所用坐标一致（world 为米，归一化坐标为画面比例） */
  scale: number;
  source: 'world' | 'image';
}

/* -------------------------------------- 几何工具 -------------------------------------- */

function dist(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** 关节 b 处的内角（度）：b→a 与 b→c 的夹角，180° = 伸直 */
function jointAngleDeg(a: Vec3, b: Vec3, c: Vec3): number {
  const ux = a.x - b.x;
  const uy = a.y - b.y;
  const uz = a.z - b.z;
  const vx = c.x - b.x;
  const vy = c.y - b.y;
  const vz = c.z - b.z;
  const norm = Math.sqrt((ux * ux + uy * uy + uz * uz) * (vx * vx + vy * vy + vz * vz));
  if (!(norm > 1e-12)) return 180;
  const cos = (ux * vx + uy * vy + uz * vz) / norm;
  return Math.acos(cos < -1 ? -1 : cos > 1 ? 1 : cos) * RAD_TO_DEG;
}

/** 软区间：value 在 [lo, hi] 内得 1，向外在 feather 范围内线性降到 0 */
function band(value: number, lo: number, hi: number, feather: number): number {
  if (value < lo) return clamp01(1 - (lo - value) / feather);
  if (value > hi) return clamp01(1 - (value - hi) / feather);
  return 1;
}

const finitePoint = (p: Vec3): boolean => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);

/* -------------------------------------- 合理度 -------------------------------------- */

/**
 * 关键点几何合理度：真实手的骨长比例落在一个很宽的区间里，误检 / 残缺的手通常同时违反多条。
 * 取各条软区间的平均值（而不是乘积），这样即使某一条区间定得偏窄，真实手也只是轻微降权而不会被整体否决。
 * 全部判据都是「比例」，不用绝对长度，所以 world 与归一化两套坐标可以共用。
 */
function plausibility(p: Vec3[], s: number, metric: boolean): number {
  if (!(s > 1e-9)) return 0;
  const scores: number[] = [];
  for (const base of FINGER_BASE) {
    const mcp = p[base];
    const pip = p[base + 1];
    const dip = p[base + 2];
    const tip = p[base + 3];
    const l1 = dist(mcp, pip);
    const l2 = dist(pip, dip);
    const l3 = dist(dip, tip);
    if (!(l1 > 1e-9 && l2 > 1e-9)) return 0;
    // 近节 > 中节 > 末节，比例接近真实手
    scores.push(band(l2 / l1, 0.42, 0.9, 0.2));
    scores.push(band(l3 / l2, 0.45, 1.05, 0.2));
    // 四指根部彼此靠近且间距相当（约 0.25 s）
    if (base !== 17) scores.push(band(dist(p[base], p[base + 4]) / s, 0.12, 0.45, 0.08));
    // 只有米制坐标才有稳定的绝对长度；归一化坐标会被透视压缩
    if (metric) scores.push(band(l1 / s, 0.26, 0.66, 0.1));
  }
  const metacarpal = dist(p[1], p[2]);
  if (!(metacarpal > 1e-9)) return 0;
  scores.push(band(dist(p[2], p[3]) / metacarpal, 0.35, 0.95, 0.2));
  scores.push(band(dist(p[3], p[4]) / metacarpal, 0.3, 0.85, 0.2));
  scores.push(band(metacarpal / s, 0.3, 0.75, 0.12));
  scores.push(band(dist(p[0], p[5]) / s, 0.6, 1.3, 0.2));
  scores.push(band(dist(p[0], p[17]) / s, 0.5, 1.2, 0.2));
  if (metric) scores.push(band(s, 0.04, 0.17, 0.02));
  let sum = 0;
  for (const v of scores) sum += v;
  return sum / scores.length;
}

/* -------------------------------------- 分类主函数 -------------------------------------- */

/**
 * 由特征推出姿态标签（不含捏合）。
 * 传入 stable / hysteresis 时使用迟滞带的「保持」一侧：当前是握拳就放宽退出条件，避免阈值附近来回跳。
 */
export function deriveShape(
  f: Pick<HandFeatures, 'straight' | 'straightCount' | 'openness' | 'indexStraight' | 'indexOut' | 'thumbStraight' | 'pinchRatio'>,
  th: ClassifierThresholds,
  stable: GestureLabel = 'none',
): GestureLabel {
  const fistLimit = stable === 'fist' ? th.fistExit : th.fistEnter;
  const openLimit = stable === 'open' ? th.openExit : th.openEnter;
  // 「捏得够近且食指伸出」的手型不是握拳（即使还没进入捏合状态）
  const notPinchLike = !(f.indexOut && f.pinchRatio < th.pinchExitRatio);
  if (f.straightCount === 0 && notPinchLike && f.openness < fistLimit) return 'fist';
  if (f.straightCount >= th.openMinFingers && f.thumbStraight && f.openness > openLimit) return 'open';
  if (f.indexStraight && !f.straight[1] && !f.straight[2] && !f.straight[3]) return 'point';
  return 'none';
}

/** 提取几何特征。关键点数量或数值不合法时返回 null */
export function extractFeatures(points: Vec3[], handednessScore: number, source: 'world' | 'image', th: ClassifierThresholds): HandFeatures | null {
  if (points.length !== 21) return null;
  for (const point of points) if (!finitePoint(point)) return null;

  const s = dist(points[0], points[9]);
  const fingerExtension: [number, number, number, number] = [0, 0, 0, 0];
  const straight: [boolean, boolean, boolean, boolean] = [false, false, false, false];
  let straightCount = 0;
  FINGER_BASE.forEach((base, i) => {
    const pipAngle = jointAngleDeg(points[base], points[base + 1], points[base + 2]);
    const extension = clamp01((pipAngle - th.extensionMinDeg) / (th.extensionMaxDeg - th.extensionMinDeg));
    fingerExtension[i] = extension;
    const tipFarther = dist(points[base + 3], points[0]) > dist(points[base + 1], points[0]) * th.tipOverPipRatio;
    if (pipAngle > th.straightAngleDeg && tipFarther) {
      straight[i] = true;
      straightCount++;
    }
  });

  const thumbAngle = Math.min(jointAngleDeg(points[1], points[2], points[3]), jointAngleDeg(points[2], points[3], points[4]));
  const thumbExtension = clamp01((thumbAngle - th.thumbMinDeg) / (th.thumbMaxDeg - th.thumbMinDeg));
  const thumbStraight = thumbAngle > th.thumbStraightDeg;

  const palm: Vec3 = { x: 0, y: 0, z: 0 };
  for (const index of [0, 5, 9, 13, 17]) {
    palm.x += points[index].x / 5;
    palm.y += points[index].y / 5;
    palm.z += points[index].z / 5;
  }

  const weightSum = 4 + th.thumbWeight;
  let openness = (thumbExtension * th.thumbWeight) / weightSum;
  for (const extension of fingerExtension) openness += extension / weightSum;

  const pinchRatio = dist(points[4], points[8]) / s;
  const indexOut = dist(points[8], palm) / s > th.indexOutPalmRatio && dist(points[8], points[0]) / s > th.indexOutWristRatio;

  const features: HandFeatures = {
    gesture: 'none',
    openness,
    pinch: 1 - smoothstep(th.pinchFullRatio, th.pinchZeroRatio, pinchRatio),
    confidence: handednessScore,
    shape: 'none',
    pinchRatio,
    fingerExtension,
    straight,
    straightCount,
    indexStraight: straight[0],
    thumbExtension,
    thumbStraight,
    indexOut,
    plausibility: 0,
    scale: s,
    source,
  };
  features.plausibility = plausibility(points, s, source === 'world');
  features.confidence = clamp01(handednessScore) * features.plausibility;
  features.shape = deriveShape(features, th);
  features.gesture = pinchRatio < th.pinchEnterRatio && indexOut ? 'pinch' : features.shape;
  return features;
}

/** 一次原始检测 → 单帧特征。21 点不完整时返回 null。
 *  @param aspectRatio 画面宽 / 高。只用归一化坐标时（没有 worldLandmarks）需要它把 x、z 拉回与 y 同一尺度；
 *                     MediaPipe 的 x、y 是分别按画面宽、高归一化的，16:9 的画面里手会被横向压扁 1.78 倍 */
export function classifyHand(
  observation: HandObservation,
  th: ClassifierThresholds = DEFAULT_CLASSIFIER_THRESHOLDS,
  aspectRatio = 1,
): HandFeatures | null {
  const score = Number.isFinite(observation.handednessScore) ? observation.handednessScore : 0;
  if (observation.worldLandmarks?.length === 21) {
    return extractFeatures(observation.worldLandmarks, score, 'world', th);
  }
  if (observation.landmarks?.length === 21) {
    let points = observation.landmarks;
    if (aspectRatio !== 1 && aspectRatio > 0 && Number.isFinite(aspectRatio)) {
      points = observation.landmarks.map((point) => ({ x: point.x * aspectRatio, y: point.y, z: point.z * aspectRatio }));
    }
    return extractFeatures(points, score, 'image', th);
  }
  return null;
}
