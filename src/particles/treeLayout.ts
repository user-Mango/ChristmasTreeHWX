import { Color, Vector3 } from 'three';
import { TAU, clamp, clamp01, gaussian, lerp, mulberry32, randomUnitVector, randRange } from '../core/math';
import type { Rng } from '../core/math';
import { PALETTE } from '../core/palette';
import { SPIRAL_STRANDS, SPIRAL_TURNS, TREE, TREE_CENTER, branchPoint, envelopeRadius, strandPhase, tierSpan, treeHeight } from './treeShape';

/**
 * 粒子树 / 星河的布局生成（纯函数，全部随机数来自 mulberry32，同一种子必然得到同一份布局）。
 *
 * 每颗粒子同时拥有两个「归宿」：树上的位置与星河中的位置。两者不是各自独立采样再随意配对，
 * 而是按一组连续坐标（方位角 θ、归一化高度 h、归一化半径 u）映射得到，于是树上相邻的粒子
 * 在星河里依然相邻——聚合 / 扩散时像整体舒展开，而不是被打乱后重新洗牌。
 */

/** 布局随机种子：固定下来，保证各次加载之间的形态可以截图对比 */
export const LAYOUT_SEED = 0x51e77;

/** 粒子种类（attribute aKind）：决定着色器里的光斑画法、闪烁方式与漂浮幅度 */
export const PARTICLE_KIND = {
  /** 细尘：构成树体的基调 */
  dust: 0,
  /** 亮尘：更亮更大的光点 */
  bright: 1,
  /** 四芒闪光：稀疏的星形亮点 */
  star: 2,
  /** 金色余烬：漂浮在枝叶外侧的金色尘埃 */
  ember: 3,
} as const;

export type ParticleKind = (typeof PARTICLE_KIND)[keyof typeof PARTICLE_KIND];

/**
 * 各类粒子的世界尺寸范围（attribute aSize，单位约等于「米」，指光斑的外径）。
 * 按默认机位（距离约 17、900 像素高）换算：细尘约 1 ~ 2.5 像素，亮尘约 2 ~ 4 像素，
 * 四芒星约 6 ~ 11 像素（闪烁瞬间更大一些）。只有四芒星允许长到 6 像素以上：
 * 亮尘如果也是七八像素的圆盘，几千个叠在树冠上就是一片白，单颗根本数不出来。
 */
export const SIZE_RANGE: Readonly<Record<number, readonly [number, number]>> = {
  [PARTICLE_KIND.dust]: [0.024, 0.052],
  [PARTICLE_KIND.bright]: [0.036, 0.066],
  [PARTICLE_KIND.star]: [0.1, 0.16],
  [PARTICLE_KIND.ember]: [0.042, 0.075],
};

/** 树形态下各类空间分布的占比（其余约 6% 是枝梢高光） */
export const LAYOUT_RATIO = { surface: 0.7, volume: 0.18, trunk: 0.06 } as const;

/**
 * HDR 亮度（aColor 的倍数）。整张表是按渲染管线反推出来的：
 *
 *   - 加色混合下一颗粒子的峰值贡献约为 1.2 × aColor × 着色器里的闪烁系数；
 *   - Bloom 阈值 0.8，而且是「过线即整颗通过」：只超一点点也照样整颗进辉光。
 *     所以「常态略高于阈值」并不省能量，真正省能量的做法是常态低于阈值、只在一闪之间越过。
 *
 * 48k 颗粒子的树冠在默认机位下只有十几万个像素，平均每三四个像素就有一颗粒子。
 * 亮度是这样分配的：
 *   - 细尘（约九成）：常态 0.2 ~ 0.5，始终低于阈值，不发光，只负责体积、质感和银白 / 冰蓝的底色；
 *   - 亮尘 / 四芒星（约 5%）：常态是一颗带颜色的安静小点，偶尔一闪才升到 1.5 ~ 3，
 *     是画面里真正「闪」的光——任意时刻在闪的只有一两百颗，数得清；
 *   - 金色余烬：0.3 ~ 0.5 的饱和金色。色调映射会把亮颜色往白里推，压暗才留得住金色；
 *   - 内部填充与树干最暗：层与层之间的台阶、树冠内部要暗得下去，轮廓才读得出来。
 */
export const BRIGHTNESS = {
  dust: [0.26, 0.62],
  bright: [0.55, 0.95],
  star: [0.85, 1.35],
  ember: [0.55, 0.95],
  /** 树冠内部的体积填充（深冰蓝）：暗，只提供厚度 */
  volume: [0.2, 0.45],
  volumeBright: [0.3, 0.55],
  /** 树干：深金棕本身极暗（亮度约 0.1），要放大一些才看得见是一根暖色的柱子 */
  bark: [1.2, 2.2],
  trunkEmber: [0.5, 0.85],
  /** 枝梢高光：贴在每层枝梢的边缘，把分层的轮廓勾出来 */
  tipDust: [0.3, 0.7],
  tipBright: [0.6, 1],
  tipStar: [0.85, 1.35],
} as const;

/** 粒子的空间分布来源：用于决定它在星河中更可能去核球、旋臂还是晕 */
const ORIGIN = { surface: 0, volume: 1, trunk: 2, tip: 3 } as const;

/**
 * 粒子揭示参数的上限。彗星到达 1 就停了，而树顶附近粒子的揭示参数可以非常接近 1：
 * 差一点点就位的粒子将永远差一点点。截到 0.9 可以保证三条光带走完时全部粒子都已到位
 * （k = (comet - aBuild.x) / 0.10，comet 最大为 1）。
 */
export const BUILD_T_MAX = 0.9;

/**
 * 星河的几何：中心在 TREE_CENTER，3 条对数螺旋臂 + 核球 + 球形晕，整体绕 X 轴倾斜。
 * 盘面坐标以 TREE_CENTER 为原点，x / z 为盘面，y 为盘面法向。
 */
export const GALAXY = {
  arms: 3,
  /** 旋臂内端半径 */
  innerRadius: 3.5,
  /** 旋臂外端半径 */
  outerRadius: 14,
  /** 每条臂从内端到外端缠绕的角度（0.75 圈） */
  sweep: 0.75 * TAU,
  /** 对数螺旋增长率：r = innerRadius · exp(pitch · θ) */
  pitch: Math.log(14 / 3.5) / (0.75 * TAU),
  /** 核球有效半径 */
  coreRadius: 2,
  /** 晕的最远半径 */
  haloRadius: 12,
  /** 盘面绕 X 轴的倾角（弧度） */
  tilt: (14 * Math.PI) / 180,
} as const;

export interface TreeLayoutData {
  readonly count: number;
  /** aTree：树上的位置 */
  readonly tree: Float32Array;
  /** aGalaxy：星河中的位置 */
  readonly galaxy: Float32Array;
  /** aSeed：4 个独立随机数 */
  readonly seed: Float32Array;
  /** aColor：线性 HDR 颜色（已含明暗变化） */
  readonly color: Float32Array;
  /** aSize：世界尺寸 */
  readonly size: Float32Array;
  /** aKind：粒子种类 */
  readonly kind: Float32Array;
  /** aBuild：(螺旋参数 t, 所属光带序号) */
  readonly build: Float32Array;
}

// ---------------------------------------------------------------------------
// 颜色（线性值）。THREE.Color 按 sRGB 解释十六进制并转成线性，正是着色器需要的空间。
// ---------------------------------------------------------------------------

const SILVER = new Color(PALETTE.silverWhite);
const ICE = new Color(PALETTE.iceBlue);
const DEEP_ICE = new Color(PALETTE.deepIce);
const GOLD = new Color(PALETTE.gold);
const AMBER = new Color(PALETTE.amber);
/** 树干的深金棕 */
const BARK = new Color(0x7a4a26);

/**
 * 细尘的基色：银白 / 冰蓝 / 暖金三峰。金色占两成，给树身铺一层暖金基调，
 * 与亮尘、余烬的金色呼应，树才不显得一片冷白、更有节日暖意。
 * 冰蓝一端往深冰蓝压：冰蓝 (0.28, 0.65, 1.0) 在一两像素的小点上和银白几乎分不开，
 * 压深之后 R 通道降下来，蓝才认得出。
 */
function dustColor(rng: Rng): { color: Color; ice: number } {
  const roll = rng();
  if (roll < 0.4) return { color: mixColor(SILVER, ICE, rng() * 0.3), ice: 0 };
  if (roll < 0.8) return { color: mixColor(ICE, DEEP_ICE, rng() * 0.55), ice: 1 };
  // 暖金：偏 gold，混入少量 amber 增加层次
  return { color: mixColor(GOLD, AMBER, rng() * 0.5), ice: 0 };
}

/** 各旋臂起点的方位角（均匀分布在圆周上） */
const ARM_PHASE = Array.from({ length: GALAXY.arms }, (_, j) => (j / GALAXY.arms) * TAU);

/** 各枝层底部的半径，按枝层序号索引 */
const TIER_RADIUS: readonly number[] = Array.from({ length: TREE.tiers }, (_, t) => envelopeRadius(t / TREE.tiers));

/**
 * 各枝层的抽样权重：按枝层曲面「朝向相机的投影面积」加权（约 ∝ 半径^2.2）。
 * 上层枝条的坡度很陡（接近竖直），在屏幕上只占很窄的一条；按周长甚至按面积加权都会让
 * 上层分到过多粒子、挤成一团白，而底部两层稀稀拉拉。
 */
const TIER_CDF: readonly number[] = (() => {
  const cumulative: number[] = [];
  let acc = 0;
  for (const r of TIER_RADIUS) {
    acc += Math.pow(r, 2.2);
    cumulative.push(acc);
  }
  return cumulative.map((v) => v / acc);
})();

/** 每层枝条的条数：枝层越大枝条越多 */
const tierBranchCount = (tier: number): number => Math.max(4, Math.round(TIER_RADIUS[tier] * 10));

/** 确定性的伪随机（不是粒子随机数流的一部分）：让各条枝条的方位有固定的参差 */
const hash01 = (a: number, b: number): number => {
  const v = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return v - Math.floor(v);
};

function sampleTier(rng: Rng): number {
  const r = rng();
  for (let t = 0; t < TREE.tiers; t++) {
    if (r < TIER_CDF[t]) return t;
  }
  return TREE.tiers - 1;
}

/** 方位角归一化到 [0, TAU) */
const wrapAngle = (a: number): number => ((a % TAU) + TAU) % TAU;

/** 光带的参数每增加 1，绕树转过的角度 */
const SPIRAL_ANGLE_PER_T = TAU * SPIRAL_TURNS;

/**
 * 粒子的构建顺序：[揭示参数 t, 所属的光带]。那条光带上的彗星走到参数 t 时，粒子在彗星头部浮现。
 *
 * 归属按方位角定：在粒子所在的高度上，三条光带各处在一个方位角（彼此相差 120°），
 * 离粒子方位角最近的那条就是它的光带。揭示参数取「彗星经过粒子所在方位角时」的参数，
 * 与粒子自身的高度最多相差 60° / 5.5 圈 ≈ 0.03（上下 0.2 个单位以内）。
 *
 * 这样每颗彗星扫的都是自己面前约 120° 宽的一片，粒子在彗星头部浮现、飞进树里，
 * 彗星始终站在已建成区域的最上沿，三条光带各带一片、交错着盘旋上升。
 *
 * 不能取「光带最近一次经过该方位角」的参数：那等于等彗星转到粒子下方一个螺距处才出现，
 * 已建成的部分反而比彗星高出一个螺距——看起来是自下而上地一层层「填」，看不出螺旋；
 * 而且三条光带里起始最早的那条永远「最先到达」，另外两颗彗星一颗粒子也扫不出来。
 */
function buildOrderOf(x: number, y: number, z: number): readonly [t: number, strand: number] {
  const h = clamp01((y - TREE.baseY) / (TREE.topY - TREE.baseY));
  const theta = Math.atan2(z, x);
  let strand = 0;
  let best = Infinity;
  for (let s = 0; s < SPIRAL_STRANDS; s++) {
    // 光带在该高度上的方位角与粒子方位角之差，折到 (-π, π]
    const d = wrapAngle(theta - strandPhase(s) - SPIRAL_ANGLE_PER_T * h + Math.PI) - Math.PI;
    if (Math.abs(d) < Math.abs(best)) {
      best = d;
      strand = s;
    }
  }
  return [clamp(h + best / SPIRAL_ANGLE_PER_T, 0, BUILD_T_MAX), strand];
}

/** 混合两种颜色（只在布局阶段调用，不进帧循环，返回新对象无妨） */
const mixColor = (a: Color, b: Color, t: number): Color => a.clone().lerp(b, clamp01(t));

/** 金色尘埃的基色：在 gold 与 amber 之间偏 gold */
const goldMix = (rng: Rng): Color => mixColor(GOLD, AMBER, 0.15 + 0.45 * rng());

/** 明暗的空间起伏：低频、连续，避免整棵树亮度均一而糊成一片 */
const shadeOf = (angle: number, h: number): number =>
  (0.9 + 0.1 * Math.cos(angle * 2 + 0.7)) * (0.92 + 0.16 * h);

const armUnit = new Vector3();
const center = new Vector3();
const radial = new Vector3();
const tangent = new Vector3();
const normal = new Vector3();

/**
 * 树上的连续坐标 → 星河位置（世界坐标，已倾斜）。
 *
 * 旋臂不是独立采样再硬配对的：先把粒子按 (θ, h, u) 连续地铺成一个带扭转的圆盘（基座），
 * 再沿径向把它吸向同方位角上最近的那条对数螺旋臂。因为相邻两条臂的交点处半径相同，
 * 「最近臂」的切换是连续的，整个映射没有接缝。
 */
function galaxyOf(
  theta: number,
  h: number,
  u: number,
  origin: number,
  kind: number,
  rng: Rng,
  out: Float32Array,
  o: number,
): void {
  let x = 0;
  let y = 0;
  let z = 0;

  // 核球：树干与树冠内侧的粒子留在中心
  const coreChance = origin === ORIGIN.trunk ? 0.8 : origin === ORIGIN.volume ? (u < 0.5 ? 0.75 : 0.03) : 0.05;
  // 晕：枝梢这类「最外层」的粒子更容易散到球状晕里
  const haloChance = u > 0.95 ? 0.36 : 0.13;
  // 树的方位角加上随半径、高度的扭转，得到星系方位角：扩散时整棵树像被拧开一样舒展
  const phi0 = theta + 0.85 * Math.min(u, 1.2) + 0.55 * (1 - h);

  if (rng() < coreChance) {
    randomUnitVector(rng, armUnit);
    const r = Math.abs(gaussian(rng)) * 1.05 + rng() * 0.18;
    x = armUnit.x * r;
    z = armUnit.z * r;
    y = armUnit.y * r * 0.62;
  } else if (kind !== PARTICLE_KIND.dust && rng() < 0.5) {
    // 外围流光：会发光的粒子（四芒、亮尘、余烬）有一半沿着它所指的那条臂的外端继续螺旋出去，越远越稀
    let arm = 0;
    let ahead = -1;
    for (let j = 0; j < GALAXY.arms; j++) {
      const a = wrapAngle(phi0 - ARM_PHASE[j]);
      if (a > ahead) {
        ahead = a;
        arm = j;
      }
    }
    const r = GALAXY.outerRadius + Math.pow(rng(), 1.6) * 4.6;
    const phi = ARM_PHASE[arm] + ahead + Math.log(r / GALAXY.outerRadius) / GALAXY.pitch + gaussian(rng) * 0.04;
    x = Math.cos(phi) * r;
    z = Math.sin(phi) * r;
    y = gaussian(rng) * (0.3 + 0.1 * (r - GALAXY.outerRadius));
  } else if (rng() < haloChance) {
    const r = Math.min(GALAXY.haloRadius, 1.6 - Math.log(1 - rng()) * 2.3);
    // 纬度跟树上的高度对应（树底 → 盘面下方，树顶 → 上方）。超出的部分要「折叠」回来而不是截断：
    // 截断到 ±1 等于把粒子全钉在极轴上，星河里会出现一条从核球向下的竖线
    const v = (h - 0.5) * 1.4 + gaussian(rng) * 0.25;
    const lat = Math.abs(v) > 1 ? Math.sign(v) * (2 - Math.abs(v)) : v;
    const ring = Math.sqrt(Math.max(0, 1 - lat * lat));
    x = Math.cos(phi0) * ring * r;
    z = Math.sin(phi0) * ring * r;
    y = lat * r * 0.7;
  } else {
    // 基座圆盘：径向位置跟随树上的离心程度。半径取对数尺度，让基座从内到外铺得开——
    // 否则粒子全挤在最外圈，每个方位角上只有外侧那条臂分得到粒子，内侧的臂就成了空架子。
    // 枝梢之外的飞絮（u > 1）不能再往更远处指数增长，否则会被甩到二三十个单位之外。
    const uc = Math.min(u, 1.05);
    const r0 = Math.min(15, 3 * Math.pow(12.5 / 3, Math.pow(uc, 2.2)) * Math.exp(gaussian(rng) * 0.22));
    // 同一方位角射线上离基座最近的那条臂
    let armR = r0;
    let best = Infinity;
    for (let j = 0; j < GALAXY.arms; j++) {
      const a = wrapAngle(phi0 - ARM_PHASE[j]);
      if (a > GALAXY.sweep) continue;
      const ra = GALAXY.innerRadius * Math.exp(GALAXY.pitch * a);
      const d = Math.abs(Math.log(r0 / ra));
      if (d < best) {
        best = d;
        armR = ra;
      }
    }
    const along = clamp01((armR - GALAXY.innerRadius) / (GALAXY.outerRadius - GALAXY.innerRadius));
    // 近九成在臂上：臂与臂间要有足够的密度对比，旋臂才看得出来
    const onArm = rng() < 0.88;
    let r: number;
    if (onArm) {
      // 臂上粒子：贴向臂心，散布随半径增大（外端更蓬松）
      const pull = clamp(1 - Math.abs(gaussian(rng)) * 0.32, 0.2, 1);
      r = armR + (r0 - armR) * (1 - pull) * 0.3 + gaussian(rng) * lerp(0.14, 0.5, along);
    } else {
      // 臂间盘面
      r = Math.max(0.8, armR + (r0 - armR) * (0.45 + 0.55 * rng()) + gaussian(rng) * 0.5);
    }
    const thick = 0.12 + 0.4 * along + (onArm ? 0 : 0.2) + 0.5 * Math.exp(-r / 2);
    // 微小的抖动把树上的针叶簇稍微打散：星河里保留一点「星团」的结节，又不至于结成硬块
    const scatter = onArm ? 0.12 : 0.3;
    x = Math.cos(phi0) * r + gaussian(rng) * scatter;
    z = Math.sin(phi0) * r + gaussian(rng) * scatter;
    y = gaussian(rng) * thick;
  }

  // 盘面 → 世界：绕 X 轴倾斜。近端（+z）下沉、远端翘起，盘面朝向默认相机——
  // 相机自身的俯角约 14°，加上这 14° 之后视线与盘面的夹角约 28°：既能看清旋臂的盘面形状，
  // 又保留近大远小的纵深（若朝反方向倾斜，会与相机俯角相消，星河侧视成一条线）。
  const ct = Math.cos(GALAXY.tilt);
  const st = Math.sin(GALAXY.tilt);
  out[o] = TREE_CENTER.x + x;
  out[o + 1] = TREE_CENTER.y + y * ct - z * st;
  out[o + 2] = TREE_CENTER.z + y * st + z * ct;
}

/**
 * 生成 count 颗粒子的完整布局。
 * @param count 粒子数（来自 QualityPreset.treeParticles）
 * @param seed 随机种子
 */
export function generateTreeLayout(count: number, seed = LAYOUT_SEED): TreeLayoutData {
  const n = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  const rng = mulberry32(seed);
  const data: TreeLayoutData = {
    count: n,
    tree: new Float32Array(n * 3),
    galaxy: new Float32Array(n * 3),
    seed: new Float32Array(n * 4),
    color: new Float32Array(n * 3),
    size: new Float32Array(n),
    kind: new Float32Array(n),
    build: new Float32Array(n * 2),
  };
  if (n === 0) return data;

  const { tree, galaxy, seed: seeds, color, size, kind: kinds, build } = data;
  let index = 0;

  /** 把一颗粒子写入所有 attribute，并顺带算出它的星河位置与构建顺序 */
  const emit = (
    kind: number,
    origin: number,
    x: number,
    y: number,
    z: number,
    base: Color,
    brightness: number,
    sizeSkew = 1.6,
  ): void => {
    const i = index++;
    const s3 = i * 3;
    const s4 = i * 4;
    seeds[s4] = rng();
    seeds[s4 + 1] = rng();
    seeds[s4 + 2] = rng();
    seeds[s4 + 3] = rng();

    tree[s3] = x;
    tree[s3 + 1] = y;
    tree[s3 + 2] = z;
    color[s3] = base.r * brightness;
    color[s3 + 1] = base.g * brightness;
    color[s3 + 2] = base.b * brightness;

    const range = SIZE_RANGE[kind];
    // 偏向小尺寸：多数是细小的微光，少数较大的点提层次
    size[i] = lerp(range[0], range[1], Math.pow(rng(), sizeSkew));

    kinds[i] = kind;

    // 构建顺序：属于哪条光带、那条光带上的彗星走到哪里时点亮它
    const order = buildOrderOf(x, y, z);
    build[i * 2] = order[0];
    build[i * 2 + 1] = order[1];

    // 连续坐标 → 星河
    const h = clamp01((y - TREE.baseY) / (TREE.topY - TREE.baseY));
    const rho = Math.hypot(x, z);
    const u = h >= 0.999 ? 1 : rho / envelopeRadius(h);
    galaxyOf(Math.atan2(z, x), h, u, origin, kind, rng, galaxy, s3);
  };

  const nSurface = Math.min(Math.round(n * LAYOUT_RATIO.surface), n);
  const nVolume = Math.min(Math.round(n * LAYOUT_RATIO.volume), n - nSurface);
  const nTrunk = Math.min(Math.round(n * LAYOUT_RATIO.trunk), n - nSurface - nVolume);
  const nTip = n - nSurface - nVolume - nTrunk;

  // ===== 1. 枝层表面（约 70%）：针叶簇沿「主枝 + 侧枝」排列 =====
  // 簇心的方位如果完全随机，粒子就是各向同性的噪点，看不出枝条。所以七成以上的簇心落在枝条上
  // （每层若干条，从树干向外伸出），其中一部分在半路分叉出的侧枝上；其余是方位随机的散簇。
  while (index < nSurface) {
    const clusterSize = Math.min(6 + Math.floor(rng() * 9), nSurface - index);
    const tier = sampleTier(rng);
    const [hBottom, hTop] = tierSpan((tier + 0.5) / TREE.tiers);
    const rMax = envelopeRadius(hBottom);
    const drop = treeHeight(hTop) - treeHeight(hBottom);
    const branches = tierBranchCount(tier);

    // 沿枝位置明显偏向枝梢外侧：每一枝层的粒子聚在层的外缘，层内侧留出暗带——
    // 平视是层间的台阶，俯视则是一圈一圈清晰的枝层环（松树从上面看就是这个样子）；
    // 少量簇伸出枝梢之外，形成飞絮状的毛边
    const flyaway = rng() < 0.1;
    const s = flyaway ? 1 + rng() * 0.09 : 0.52 + 0.56 * Math.pow(rng(), 0.62);
    const sEff = Math.min(s, 1);

    const placement = rng();
    let branchAngle = 0; // 枝条的方向，也是针叶簇被拉长的方向
    let angle = 0; // 簇心的方位角
    let rho = rMax * sEff; // 簇心到树干的水平距离

    if (placement < 0.5) {
      // 主枝：从树干伸出。基础方位带固定的参差，簇心只在枝条附近微微抖动
      const b = Math.floor(rng() * branches);
      branchAngle = ((b + 0.2 + 0.6 * hash01(b, tier)) / branches) * TAU;
      angle = branchAngle + gaussian(rng) * ((0.1 * TAU) / branches);
    } else if (placement < 0.74) {
      // 侧枝：从主枝上的某一点分叉出去
      const b = Math.floor(rng() * branches);
      const mainAngle = ((b + 0.2 + 0.6 * hash01(b, tier)) / branches) * TAU;
      const fork = 0.45 + rng() * 0.35; // 分叉点
      const beta = (0.35 + rng() * 0.35) * (rng() < 0.5 ? 1 : -1); // 与主枝的夹角
      branchAngle = mainAngle + beta;
      const reach = rMax * (1.05 - fork) * 0.75 * (0.2 + 0.8 * sEff);
      const fx = Math.cos(mainAngle) * rMax * fork + Math.cos(branchAngle) * reach;
      const fz = Math.sin(mainAngle) * rMax * fork + Math.sin(branchAngle) * reach;
      rho = Math.hypot(fx, fz);
      angle = Math.atan2(fz, fx);
    } else {
      // 填充：方位随机的散簇，避免枝条过于规整
      angle = rng() * TAU;
      branchAngle = angle;
    }

    const sRho = rho / rMax;
    branchPoint(tier, angle, Math.min(sRho, 1), center);
    if (rho > rMax) {
      // 伸出枝梢的部分沿枝条方向继续延伸（branchPoint 内部会把 s 截到 1）
      const extra = rho - rMax;
      center.x += Math.cos(branchAngle) * extra;
      center.z += Math.sin(branchAngle) * extra;
      center.y -= (extra * drop * 2.1) / Math.max(rMax, 0.2);
    }
    // 枝层表面的起伏：针叶层不是光滑曲面，簇心在法向上有低频的凹凸
    const ripple = 0.11 * Math.sin(angle * 3 + tier * 1.9) + 0.07 * Math.sin(angle * 7 - tier * 2.6 + 1.3);
    center.y += ripple * (0.4 + 0.6 * Math.min(sRho, 1));

    // 枝层在该点的局部标架：沿枝向外（带下垂坡度）、横过枝条、法向朝上
    const slope = (-drop * 2.1 * Math.pow(sEff, 1.1)) / Math.max(rMax, 0.2);
    const cb = Math.cos(branchAngle);
    const sb = Math.sin(branchAngle);
    radial.set(cb, slope, sb).normalize();
    tangent.set(-sb, 0, cb);
    normal.crossVectors(tangent, radial).normalize();

    const h = clamp01((center.y - TREE.baseY) / (TREE.topY - TREE.baseY));
    // 每个针叶簇一个明暗系数：簇与簇之间有差异，整棵树才不会亮度均一
    const shade = shadeOf(angle, h) * randRange(rng, 0.8, 1.15);
    const fluff = 0.6 + 0.8 * Math.min(sRho, 1); // 枝梢更蓬松
    const sigmaA = 0.13 * fluff; // 沿枝散布
    const sigmaT = 0.065 * fluff; // 切向散布
    const sigmaN = sigmaT * 0.45; // 法向散布（切向 > 法向，簇被压扁贴在枝层上）

    for (let k = 0; k < clusterSize; k++) {
      // 只有约 5.5% 是「会闪」的粒子（亮尘 3.5% / 四芒 0.7% / 余烬 1.3%），其余都是不发光的细尘。
      // 48k 颗的基数下 5% 已经是两千多颗：再多的话每颗的光晕都会和邻居叠在一起，数不出单颗、糊成一片。
      const kindRoll = rng();
      const kind =
        kindRoll < 0.945
          ? PARTICLE_KIND.dust
          : kindRoll < 0.98
            ? PARTICLE_KIND.bright
            : kindRoll < 0.987
              ? PARTICLE_KIND.star
              : PARTICLE_KIND.ember;
      if (kind === PARTICLE_KIND.ember) {
        // 余烬漂在枝叶外侧，而不是贴在枝层上
        const lift = 0.15 + rng() * 0.45;
        const ot = gaussian(rng) * 0.25;
        const or = gaussian(rng) * 0.2;
        emit(
          kind,
          ORIGIN.surface,
          center.x + normal.x * lift + tangent.x * ot + radial.x * or,
          center.y + normal.y * lift + tangent.y * ot + radial.y * or + randRange(rng, -0.1, 0.4),
          center.z + normal.z * lift + tangent.z * ot + radial.z * or,
          goldMix(rng),
          randRange(rng, BRIGHTNESS.ember[0], BRIGHTNESS.ember[1]),
          1,
        );
        continue;
      }
      // 约 1/5 的粒子被甩得更远，形成针尖状的飞絮
      const longTail = rng() < 0.22 ? 2.4 : 1;
      const oa = gaussian(rng) * sigmaA * longTail;
      const ot = gaussian(rng) * sigmaT * longTail;
      const on = gaussian(rng) * sigmaN * longTail;
      const px = center.x + radial.x * oa + tangent.x * ot + normal.x * on;
      const py = center.y + radial.y * oa + tangent.y * ot + normal.y * on;
      const pz = center.z + radial.z * oa + tangent.z * ot + normal.z * on;

      let base: Color;
      let brightness: number;
      if (kind === PARTICLE_KIND.dust) {
        const dust = dustColor(rng);
        base = dust.color;
        // 冰蓝的亮度（luma）天生比银白低三成左右，不补偿的话蓝点会比白点暗一截
        const iceBoost = lerp(1, 1.35, dust.ice);
        brightness = shade * randRange(rng, BRIGHTNESS.dust[0], BRIGHTNESS.dust[1]) * iceBoost;
      } else if (kind === PARTICLE_KIND.bright) {
        // 亮尘：以冰蓝为主，银白次之，约四分之一是金色——金色与细尘的暖金呼应
        const roll = rng();
        base = roll < 0.25 ? goldMix(rng) : roll < 0.55 ? mixColor(SILVER, ICE, rng() * 0.3) : mixColor(ICE, DEEP_ICE, rng() * 0.45);
        brightness = shade * randRange(rng, BRIGHTNESS.bright[0], BRIGHTNESS.bright[1]) * (roll >= 0.55 ? 1.25 : 1);
      } else {
        // 四芒闪光：白核，带金或冰色（金占一半，暖金星光更抢眼）
        base = mixColor(SILVER, rng() < 0.5 ? GOLD : ICE, 0.5);
        brightness = shade * randRange(rng, BRIGHTNESS.star[0], BRIGHTNESS.star[1]);
      }
      emit(kind, ORIGIN.surface, px, py, pz, base, brightness);
    }
  }

  // ===== 2. 树冠内部体积填充（约 18%）：半径按平方根采样，是实心的而不是空壳 =====
  const volumeEnd = index + nVolume;
  for (; index < volumeEnd; ) {
    const hv = 1 - Math.pow(1 - rng(), 0.35); // 按体积加权，下层枝层更大
    const rho = envelopeRadius(hv) * 0.93 * Math.sqrt(rng());
    const ang = rng() * TAU;
    const y = treeHeight(hv) + gaussian(rng) * 0.05;
    const isBright = rng() >= 0.9;
    // 内部填充是更小、更饱和的青蓝星点：数量多但个头小，填出树冠的厚度而不抢表面的戏
    const range = isBright ? BRIGHTNESS.volumeBright : BRIGHTNESS.volume;
    const brightness = randRange(rng, range[0], range[1]) * (0.85 + 0.3 * hv);
    emit(
      isBright ? PARTICLE_KIND.bright : PARTICLE_KIND.dust,
      ORIGIN.volume,
      Math.cos(ang) * rho,
      y,
      Math.sin(ang) * rho,
      isBright ? ICE : DEEP_ICE,
      brightness,
      3,
    );
  }

  // ===== 3. 树干（约 6%）：深金棕色、较暗的圆柱，顶部伸入树冠后渐细 =====
  const trunkEnd = index + nTrunk;
  for (; index < trunkEnd; ) {
    const inside = rng() >= 0.82;
    const y = inside ? TREE.trunkHeight + rng() * 0.6 : rng() * TREE.trunkHeight;
    const taper = 1 - 0.25 * (y / TREE.trunkHeight);
    const ang = rng() * TAU;
    const isEmber = rng() < 0.1;
    const rad = TREE.trunkRadius * taper * (isEmber ? 1.25 + rng() * 0.9 : 0.86 + 0.14 * rng());
    emit(
      isEmber ? PARTICLE_KIND.ember : PARTICLE_KIND.dust,
      ORIGIN.trunk,
      Math.cos(ang) * rad,
      y,
      Math.sin(ang) * rad,
      isEmber ? goldMix(rng) : BARK,
      // 树干表面用纵向条纹做出一点树皮的明暗
      isEmber
        ? randRange(rng, BRIGHTNESS.trunkEmber[0], BRIGHTNESS.trunkEmber[1])
        : randRange(rng, BRIGHTNESS.bark[0], BRIGHTNESS.bark[1]) * (0.8 + 0.2 * Math.sin(ang * 9 + y * 3)),
      isEmber ? 1 : 1.4,
    );
  }

  // ===== 4. 枝梢高光（约 6%）：贴在每层枝梢边缘的更亮粒子，强化分层轮廓 =====
  const tipEnd = index + nTip;
  for (; index < tipEnd; ) {
    const tier = sampleTier(rng);
    const angle = rng() * TAU;
    const s = 0.9 + rng() * 0.12;
    const rMax = envelopeRadius(tierSpan((tier + 0.5) / TREE.tiers)[0]);
    branchPoint(tier, angle, Math.min(s, 1), center);
    if (s > 1) {
      center.x += Math.cos(angle) * (s - 1) * rMax * 0.9;
      center.z += Math.sin(angle) * (s - 1) * rMax * 0.9;
    }
    // 少量粒子沿枝梢向下垂挂，像挂着的光帘
    const hang = rng() < 0.14 ? rng() * 0.22 : 0;
    const ca = Math.cos(angle);
    const sa = Math.sin(angle);
    const ot = gaussian(rng) * 0.045;
    const or = gaussian(rng) * 0.03;
    const px = center.x - sa * ot + ca * or;
    const pz = center.z + ca * ot + sa * or;
    const py = center.y + gaussian(rng) * 0.03 - hang;
    const shade = shadeOf(angle, clamp01((py - TREE.baseY) / (TREE.topY - TREE.baseY))) * randRange(rng, 0.7, 1.25);
    // 枝梢上会闪的粒子占比更高（亮尘 30% / 四芒 8%）：每层的轮廓线由它们勾出来
    const kindRoll = rng();
    const kind =
      kindRoll < 0.62 ? PARTICLE_KIND.dust : kindRoll < 0.92 ? PARTICLE_KIND.bright : PARTICLE_KIND.star;
    let base: Color;
    let brightness: number;
    const range =
      kind === PARTICLE_KIND.bright ? BRIGHTNESS.tipBright : kind === PARTICLE_KIND.star ? BRIGHTNESS.tipStar : BRIGHTNESS.tipDust;
    const roll = rng();
    if (kind === PARTICLE_KIND.bright) {
      // 枝梢上的亮尘同样以冰蓝为主
      base = roll < 0.1 ? goldMix(rng) : roll < 0.4 ? mixColor(SILVER, ICE, rng() * 0.3) : mixColor(ICE, DEEP_ICE, rng() * 0.45);
      brightness = shade * randRange(rng, range[0], range[1]) * (roll >= 0.4 ? 1.25 : 1);
    } else if (kind === PARTICLE_KIND.star) {
      base = mixColor(SILVER, rng() < 0.4 ? GOLD : ICE, 0.5); // 白核，带金或冰色
      brightness = shade * randRange(rng, range[0], range[1]);
    } else {
      const dust = dustColor(rng);
      base = dust.color;
      brightness = shade * randRange(rng, range[0], range[1]) * lerp(1, 1.35, dust.ice);
    }
    emit(kind, ORIGIN.tip, px, py, pz, base, brightness, kind === PARTICLE_KIND.star ? 1 : 1.5);
  }

  return data;
}
