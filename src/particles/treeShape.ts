import { Vector3 } from 'three';
import { TAU, clamp01, lerp } from '../core/math';

/**
 * 圣诞树的空间几何定义——粒子树、螺旋光带、装饰物、地轨、文字都以此为唯一基准，
 * 保证各模块叠在一起时尺寸、位置完全吻合。
 *
 * 坐标系：地面为 y = 0，树沿 +Y 向上生长，相机默认在 +Z 一侧看向树。
 */
export const TREE = {
  /** 树冠底部高度 */
  baseY: 0.75,
  /** 树冠顶部高度 */
  topY: 7.0,
  /** 树冠底部半径 */
  baseRadius: 3.0,
  /** 下垂枝层的数量（分层轮廓，不是简单的圆锥）。层数越多，层与层之间的「台阶」越明显，
   *  松树枝条的层次感才读得出来——7 层时台阶被粒子的流动抹平，看上去像一颗光滑的锥子 */
  tiers: 9,
  trunkHeight: 0.95,
  trunkRadius: 0.2,
  /** 树顶星星高度 */
  starY: 7.5,
} as const;

/** 树的视觉中心（相机环绕目标） */
export const TREE_CENTER = new Vector3(0, 3.7, 0);

export const treeHeight = (h: number): number => lerp(TREE.baseY, TREE.topY, clamp01(h));

/** 外包络半径：h = 0 树底，h = 1 树顶 */
export function envelopeRadius(h: number): number {
  const t = clamp01(h);
  return TREE.baseRadius * Math.pow(1 - t, 0.92) + 0.06;
}

/** 归一化高度 h 所在枝层的 [下边缘高度, 上边缘高度]（均为 0..1） */
export function tierSpan(h: number): [bottom: number, top: number] {
  const tier = Math.min(TREE.tiers - 1, Math.max(0, Math.floor(clamp01(h) * TREE.tiers)));
  return [tier / TREE.tiers, (tier + 1) / TREE.tiers];
}

/**
 * 分层轮廓系数：u = 0 为该枝层的外缘（枝梢），u = 1 为贴着树干的根部。
 * 枝梢处系数为 1，根部约 0.4，于是相邻枝层之间形成明显的「台阶」。
 */
export function skirtFactor(u: number): number {
  return 1 - 0.6 * Math.pow(clamp01(u), 0.85);
}

/**
 * 枝层上的一点。tier ∈ [0, tiers)，angle 为绕树干的方位角，s ∈ (0, 1] 为沿枝条的位置：
 * 0 是树干处，1 是枝梢。枝条从树干处近乎水平伸出，越靠末端越下垂。
 */
export function branchPoint(tier: number, angle: number, s: number, out = new Vector3()): Vector3 {
  const [hBottom, hTop] = tierSpan((tier + 0.5) / TREE.tiers);
  const ss = clamp01(s);
  const r = envelopeRadius(hBottom) * ss;
  const y = lerp(treeHeight(hTop), treeHeight(hBottom), Math.pow(ss, 2.1));
  return out.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
}

// ---------------------------------------------------------------------------
// 螺旋光带：多条光带自底部向上盘旋，既承担「构建动画」的彗星轨迹，
// 构建完成后也作为常驻的螺旋光带留在树上。
// ---------------------------------------------------------------------------

export const SPIRAL_STRANDS = 3;
export const SPIRAL_TURNS = 5.5;
export const STRAND_START = [0.1, 0.17, 0.24] as const;
export const STRAND_SPAN = 0.56;

export const strandPhase = (strand: number): number => (strand / SPIRAL_STRANDS) * TAU;

/** 第 strand 条光带在全局构建进度 build ∈ [0,1] 时，彗星头部所在的参数 t ∈ [0,1]（1 = 已走完） */
export function strandCometT(strand: number, build: number): number {
  return clamp01((build - STRAND_START[strand % SPIRAL_STRANDS]) / STRAND_SPAN);
}

/** 螺旋光带上参数 t 处的空间位置（t = 0 树底，t = 1 树顶），贴着枝梢外包络 */
export function spiralPoint(strand: number, t: number, out = new Vector3()): Vector3 {
  const tt = clamp01(t);
  const r = envelopeRadius(tt) * 0.97 + 0.14;
  const phi = strandPhase(strand) + TAU * SPIRAL_TURNS * tt;
  return out.set(Math.cos(phi) * r, treeHeight(tt), Math.sin(phi) * r);
}

/**
 * 与空间中某点「最相关」的螺旋参数：取光带最近一次经过该点方位角时的参数 t
 * （位于该点下方一个螺距之内）。粒子以此为揭示顺序，于是粒子会顺着彗星扫过的位置依次浮现。
 */
export function spiralParamFor(point: Vector3, strand: number): number {
  const tH = clamp01((point.y - TREE.baseY) / (TREE.topY - TREE.baseY));
  const theta = Math.atan2(point.z, point.x);
  const phase = strandPhase(strand) + TAU * SPIRAL_TURNS * tH;
  const dphi = (((phase - theta) % TAU) + TAU) % TAU;
  // 浮点误差可能把「刚好重合」算成「差一整圈」，这里收回来
  return clamp01(tH - (dphi > TAU - 1e-6 ? 0 : dphi) / (TAU * SPIRAL_TURNS));
}

// ---------------------------------------------------------------------------
// 构建时间线（归一化进度 p ∈ [0,1]，所有模块共用，保证节奏完全同步）
// ---------------------------------------------------------------------------

export const BUILD_TIMELINE = {
  /** 场景中心的高亮星出现并爆发 */
  genesis: [0.0, 0.08] as const,
  /** 一道发光轨迹从中心射向树底 */
  streak: [0.07, 0.1] as const,
  /** 螺旋光带自底部向上构建（最后一条在 0.80 结束） */
  strands: [0.1, 0.8] as const,
  /** 树顶星星点燃 */
  starIgnite: [0.8, 0.9] as const,
  /** 装饰物依次亮起 */
  ornaments: [0.82, 0.98] as const,
  /** 地面光轨展开 */
  rings: [0.86, 1.0] as const,
} as const;
