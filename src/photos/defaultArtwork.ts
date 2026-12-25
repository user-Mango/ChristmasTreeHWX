import { TAU, lerp, mulberry32, smoothstep, type Rng } from '../core/math';

/**
 * 六张程序化生成的默认「照片」。风格统一为极光夜景 / 冬季 / 节日。
 *
 * 画的是「照片」而不是插画，所以几件事是刻意的：
 * - 大面积的渐变最后都叠一层细噪点，打散 8 位色深下的色带，也带出一点胶片颗粒；
 * - 有前景 / 中景 / 远景三层：远景蒙雾、前景失焦，像真的用镜头拍出来；
 * - 树是「树干 + 逐层伸出再下垂的枝条 + 沿枝的针叶簇」，山按坡向受光，极光是逐列的竖直光线帘幕——
 *   这些自然形态都不是几个几何图形能拼出来的。
 *
 * 全部用 Canvas 2D 的渐变与剪影分层绘制，不依赖 ctx.filter（旧版 Safari 不支持，会导致不同浏览器效果不一致）。
 * 所有坐标按 900 × 900 设计，渲染时整体缩放；随机性全部来自固定种子的 mulberry32，每次加载的画面完全一致。
 */

type Ctx = CanvasRenderingContext2D;
type Rgb = readonly [number, number, number];
type Pt = readonly [number, number];
type Stops = ReadonlyArray<readonly [number, string]>;
type Paint = string | CanvasGradient;

/** 画作的设计尺寸 */
export const ARTWORK_SIZE = 900;
const S = ARTWORK_SIZE;

export interface DefaultArtwork {
  readonly id: string;
  /** 拍立得下方的 caption */
  readonly caption: string;
  /** 右下角的日期 */
  readonly date: string;
  /** 在以 900 × 900 为坐标系的画布上绘制 */
  readonly paint: (ctx: Ctx, rng: Rng) => void;
}

const rgba = (c: Rgb, a: number): string => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

// ---------------------------------------------------------------------------
// 基础画笔
// ---------------------------------------------------------------------------

function linear(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, stops: Stops): CanvasGradient {
  const g = ctx.createLinearGradient(x0, y0, x1, y1);
  for (const [o, c] of stops) g.addColorStop(o, c);
  return g;
}

/** 中心亮、边缘暗的圆 */
function disc(ctx: Ctx, x: number, y: number, r: number, inner: string, outer: string): CanvasGradient {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, inner);
  g.addColorStop(1, outer);
  return g;
}

/** 整幅渐变填充 */
function fill(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, stops: Stops): void {
  ctx.fillStyle = linear(ctx, x0, y0, x1, y1, stops);
  ctx.fillRect(0, 0, S, S);
}

function tracePoly(ctx: Ctx, points: ReadonlyArray<Pt>): void {
  ctx.beginPath();
  points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.closePath();
}

function poly(ctx: Ctx, points: ReadonlyArray<Pt>, style: Paint): void {
  tracePoly(ctx, points);
  ctx.fillStyle = style;
  ctx.fill();
}

function clipPoly(ctx: Ctx, points: ReadonlyArray<Pt>): void {
  tracePoly(ctx, points);
  ctx.clip();
}

function circle(ctx: Ctx, x: number, y: number, r: number, style: Paint): void {
  ctx.fillStyle = style;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

/** 大面积的椭圆柔光。alpha 按 (1 - r)^power 衰减，色阶取得足够密以避免色带 */
function spot(ctx: Ctx, x: number, y: number, rx: number, ry: number, color: Rgb, alpha: number, power = 2.4, blend: GlobalCompositeOperation = 'lighter'): void {
  ctx.save();
  ctx.globalCompositeOperation = blend;
  ctx.translate(x, y);
  ctx.scale(rx, ry);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  const steps = 14;
  for (let i = 0; i <= steps; i++) {
    const r = i / steps;
    g.addColorStop(r, rgba(color, alpha * Math.pow(1 - r, power)));
  }
  ctx.fillStyle = g;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

/** 小光点的贴图缓存：粒子类的光点数量多，逐个建渐变太慢，改为绘制预先烘焙好的小图 */
const sprites = new Map<string, HTMLCanvasElement>();
function glowSprite(color: Rgb, power: number): HTMLCanvasElement {
  const key = `${color.join(',')}|${power}`;
  let sprite = sprites.get(key);
  if (!sprite) {
    sprite = document.createElement('canvas');
    sprite.width = sprite.height = 64;
    const c = sprite.getContext('2d');
    if (c) {
      const g = c.createRadialGradient(32, 32, 0, 32, 32, 32);
      for (let i = 0; i <= 16; i++) {
        const r = i / 16;
        g.addColorStop(r, rgba(color, Math.pow(1 - r, power)));
      }
      c.fillStyle = g;
      c.fillRect(0, 0, 64, 64);
    }
    sprites.set(key, sprite);
  }
  return sprite;
}

/** 带光晕的小光点（调用方需已设好 'lighter' 混合）。r 是光晕半径 */
function mote(ctx: Ctx, x: number, y: number, r: number, color: Rgb, alpha: number, power = 2.2): void {
  const prev = ctx.globalAlpha;
  ctx.globalAlpha = alpha;
  ctx.drawImage(glowSprite(color, power), x - r, y - r, r * 2, r * 2);
  ctx.globalAlpha = prev;
}

/** 实心小点 */
function dot(ctx: Ctx, x: number, y: number, r: number, color: Rgb, alpha = 1): void {
  const prev = ctx.globalAlpha;
  ctx.globalAlpha = alpha;
  ctx.fillStyle = rgba(color, 1);
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
  ctx.globalAlpha = prev;
}

/** 虚化光斑（bokeh）：盘面亮度基本均匀，边缘有一圈略亮的环——真实镜头焦外的样子 */
function bokeh(ctx: Ctx, x: number, y: number, r: number, color: Rgb, alpha: number): void {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, rgba(color, alpha * 0.82));
  g.addColorStop(0.7, rgba(color, alpha));
  g.addColorStop(0.9, rgba(color, alpha * 1.08));
  g.addColorStop(0.965, rgba(color, alpha * 0.42));
  g.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

function stars(ctx: Ctx, rng: Rng, count: number, yMax: number, size: number, alpha: number): void {
  for (let i = 0; i < count; i++) {
    const x = rng() * S;
    const y = Math.pow(rng(), 1.25) * yMax;
    const r = 0.45 + Math.pow(rng(), 2.2) * size;
    const a = 0.22 + rng() * alpha * (1 - (y / yMax) * 0.45);
    const warm = rng() < 0.16;
    ctx.fillStyle = warm ? `rgba(255,240,214,${a})` : `rgba(226,238,255,${a})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
    if (r > size * 0.8) spot(ctx, x, y, r * 7, r * 7, [190, 220, 255], a * 0.5, 2.6);
  }
}

/** 细噪点：加在整幅画上，打散渐变的色带并带出胶片颗粒 */
function grain(ctx: Ctx, rng: Rng, amount: number): void {
  const { width, height } = ctx.canvas;
  const image = ctx.getImageData(0, 0, width, height);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const n = (rng() - 0.5) * amount;
    data[i] += n;
    data[i + 1] += n;
    data[i + 2] += n;
  }
  ctx.putImageData(image, 0, 0);
}

function vignette(ctx: Ctx, strength: number): void {
  const g = ctx.createRadialGradient(S / 2, S / 2, 250, S / 2, S / 2, 700);
  g.addColorStop(0, 'rgba(2,4,12,0)');
  g.addColorStop(1, `rgba(2,4,12,${strength})`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
}

/** 四角星光：一长一短两对细菱形，短的那对转 45° */
function sparkle(ctx: Ctx, x: number, y: number, r: number, color: Rgb, alpha: number): void {
  ctx.save();
  ctx.translate(x, y);
  for (const [angle, len] of [
    [0, 1],
    [Math.PI / 4, 0.55],
  ]) {
    ctx.save();
    ctx.rotate(angle);
    const g = ctx.createLinearGradient(0, -r * len, 0, r * len);
    g.addColorStop(0, rgba(color, 0));
    g.addColorStop(0.5, rgba(color, alpha));
    g.addColorStop(1, rgba(color, 0));
    poly(ctx, [[0, -r * len], [r * 0.11, 0], [0, r * len], [-r * 0.11, 0]], g);
    ctx.restore();
  }
  ctx.restore();
}

/** 强光源的镜头光晕：一条细长的横向光线，加上沿「光源 ↔ 画面中心」分布的几个彩色鬼影 */
function lensFlare(ctx: Ctx, x: number, y: number, strength: number): void {
  spot(ctx, x, y, 540, 4, [200, 222, 255], 0.34 * strength, 1.4);
  const ghosts: Array<[number, number, Rgb, number]> = [
    [0.55, 26, [120, 200, 255], 0.1],
    [1.2, 17, [255, 196, 150], 0.08],
    [1.7, 36, [150, 140, 255], 0.05],
  ];
  for (const [k, r, c, a] of ghosts) {
    // 鬼影关于画面中心与光源对称，再向外推 k 倍
    spot(ctx, S / 2 - (x - S / 2) * k, S / 2 - (y - S / 2) * k, r, r, c, a * strength, 2.0);
  }
}

// ---------------------------------------------------------------------------
// 自然形态
// ---------------------------------------------------------------------------

interface MountainOptions {
  baseY: number;
  height: number;
  freq: number;
  /** 尖峰程度 0..1 */
  sharp: number;
  seed: number;
  /** 背光坡面的颜色 */
  foot: Rgb;
  /** 受光坡面的颜色 */
  lit: Rgb;
  /** 高过这条线的部分开始积雪（0..1） */
  snowLine: number;
  snowLit?: Rgb;
  snowShade?: Rgb;
}

/**
 * 按列绘制的山体：每一小段山脊按自己的坡向决定受光还是背光（光从左边来），
 * 于是同一座山上同时有亮坡与暗坡，像被斜照的阳光或极光勾出棱线——比整片渐变更像真的雪山。
 */
function mountain(ctx: Ctx, o: MountainOptions): void {
  /** 山脊的三个低频起伏：决定山的大形态 */
  const shape = (x: number): number => {
    const a = 0.5 + 0.5 * Math.sin(x * o.freq + o.seed);
    const b = 0.5 + 0.5 * Math.sin(x * o.freq * 0.43 + o.seed * 1.7);
    const c = 0.5 + 0.5 * Math.sin(x * o.freq * 2.31 + o.seed * 2.9);
    // 主峰是顶尖略钝的帐形；再并上一条频率不成倍数的副脊，两座主峰之间于是各有自己的小峰。
    // 只有一条帐形波的话，山脊是一排等间距的纸折角
    const peak = 1 - Math.pow(Math.abs(2 * a - 1), 1.3);
    const a2 = 0.5 + 0.5 * Math.sin(x * o.freq * 2.13 + o.seed * 3.7);
    const peak2 = (1 - Math.abs(2 * a2 - 1)) * 0.66;
    return (o.sharp * Math.max(peak, peak2) + (1 - o.sharp) * a) * (0.6 + 0.4 * b) + 0.1 * c;
  };
  /** 叠上高频的细节，得到最终的山脊线 */
  const crest = (x: number): number =>
    Math.min(1, shape(x) + 0.05 * (0.5 + 0.5 * Math.sin(x * o.freq * 5.13 + o.seed * 4.3)) + 0.02 * (0.5 + 0.5 * Math.sin(x * o.freq * 11.7 + o.seed * 6.1)));
  const snowLit = o.snowLit ?? [236, 246, 255];
  const snowShade = o.snowShade ?? [150, 180, 222];
  for (let x = -4; x <= S + 4; x += 1) {
    const top = crest(x);
    // 坡向只由低频决定、并且隔开一段距离求差分：细节的高频若也参与，相邻两列的明暗会跳变。
    // 再用 smoothstep 把过渡收紧——过渡太宽的话，亮坡与暗坡之间是一段柔和的渐变，山看上去像缎面
    const slope = shape(x + 18) - shape(x - 18);
    const light = smoothstep(0.22, 0.78, 0.5 - slope * 9);
    const snow = smoothstep(o.snowLine - 0.1, o.snowLine + 0.24, top);
    ctx.fillStyle = rgba(mix(mix(o.foot, o.lit, light), mix(snowShade, snowLit, light), snow), 1);
    // 一列是一像素宽、落在整数坐标上：边缘与像素对齐，不会因为抗锯齿的交叠在山面上留下竖条纹
    ctx.fillRect(x, o.baseY - o.height * top, 1, o.height * top + 6);
  }
}

interface SpruceOptions {
  /** 枝干的颜色 */
  boughs: Paint;
  trunk?: Paint;
  /** 枝条上沿积雪的颜色；不传则不画雪 */
  snow?: string;
}

/** 二次贝塞尔曲线上参数 t 处的点 */
function quadPoint(p0: Pt, c: Pt, p1: Pt, t: number): Pt {
  const u = 1 - t;
  return [u * u * p0[0] + 2 * u * t * c[0] + t * t * p1[0], u * u * p0[1] + 2 * u * t * c[1] + t * t * p1[1]];
}

interface Bough {
  from: Pt;
  ctrl: Pt;
  tip: Pt;
  /** 0 是树顶那一层，1 是最下面一层 */
  t: number;
}

/**
 * 云杉。分三步：
 *   ① 先把每一层枝条的枝尖连成轮廓，填出一个实心的锥形——枝条长度带随机抖动，轮廓于是参差而不对称；
 *   ② 再沿每根枝条的外半段向下斜出针叶簇，越过轮廓形成「须状」的毛边；
 *   ③ 积雪压在每根枝条的上沿，一层层断续的白线。
 * 只画线条不填实心的话，远看是一个空心的线框，不像树。
 */
function spruce(ctx: Ctx, rng: Rng, x: number, baseY: number, height: number, width: number, o: SpruceOptions): void {
  const top = baseY - height;
  const layers = Math.max(6, Math.round(height / 9));
  const boughs: Bough[] = [];
  const tips: Pt[] = [];
  for (let i = 0; i < layers; i++) {
    const t = i / (layers - 1);
    const y = top + height * 0.04 + height * 0.92 * t;
    const span = Math.max(1.2, width * 0.5 * Math.pow(t, 0.82));
    for (const side of [-1, 1]) {
      const length = span * (0.86 + rng() * 0.28);
      const droop = length * (0.22 + rng() * 0.16);
      const from: Pt = [x, y];
      const ctrl: Pt = [x + (side * length) / 2, y - droop * 0.25];
      const tip: Pt = [x + side * length, y + droop];
      boughs.push({ from, ctrl, tip, t });
      tips.push(tip);
    }
  }

  ctx.save();
  ctx.lineCap = 'round';
  if (o.trunk) {
    // 树干只在下部露出来，往上被枝条盖住
    ctx.fillStyle = o.trunk;
    ctx.fillRect(x - width * 0.028, top + height * 0.3, width * 0.056, height * 0.72);
  }

  // ① 实心的锥形：右侧（每层的第二个枝尖）自上而下，到底部后沿左侧再自下而上回来
  ctx.fillStyle = o.boughs;
  ctx.beginPath();
  ctx.moveTo(x, top);
  for (let i = 1; i < tips.length; i += 2) ctx.lineTo(tips[i][0], tips[i][1]);
  ctx.lineTo(x + width * 0.03, baseY);
  ctx.lineTo(x - width * 0.03, baseY);
  for (let i = tips.length - 2; i >= 0; i -= 2) ctx.lineTo(tips[i][0], tips[i][1]);
  ctx.closePath();
  ctx.fill();

  // ② 须状边缘
  ctx.strokeStyle = o.boughs;
  for (const { from, ctrl, tip, t } of boughs) {
    const length = Math.hypot(tip[0] - from[0], tip[1] - from[1]);
    const dir = Math.sign(tip[0] - x);
    const twigs = 3 + Math.round(length / 9);
    ctx.lineWidth = 0.9 + t * 0.9;
    for (let k = 0; k < twigs; k++) {
      const [px, py] = quadPoint(from, ctrl, tip, 0.28 + (k / twigs) * 0.72 + rng() * 0.03);
      const twig = (3 + length * 0.14) * (1 - (k / twigs) * 0.3) * (0.7 + rng() * 0.6);
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(px + dir * twig * 0.18, py + twig);
      ctx.stroke();
    }
    // 枝梢再拖出一根下垂得更长的枝条
    ctx.beginPath();
    ctx.moveTo(tip[0], tip[1]);
    ctx.lineTo(tip[0] + dir * length * 0.04, tip[1] + length * 0.14 + 2);
    ctx.stroke();
  }

  // ③ 积雪：压在每根枝条的上沿。有的枝条雪厚、有的几乎没雪，靠外的部分断断续续
  if (o.snow) {
    ctx.strokeStyle = o.snow;
    // 每一层枝条整体积雪的程度各不相同：有的整层盖满，有的一层几乎裸露——雪是一阵一阵落下来的
    for (let layer = 0; layer < layers; layer++) {
      const layerCover = 0.2 + rng() * 0.7 + (layer / layers) * 0.2;
      for (const side of [0, 1]) {
        const { from, ctrl, tip, t } = boughs[layer * 2 + side];
        const cover = Math.min(1, layerCover * (0.7 + rng() * 0.5));
        if (cover < 0.5) continue;
        ctx.lineWidth = (0.9 + t * 1.6) * (0.6 + cover * 0.9);
        // 雪是一段一段首尾相接的，段的长短与断口都带随机；逐段独立地掷骰子会撒成均匀的白点
        const segments = 9;
        const step = 0.86 / segments;
        let k = Math.floor(rng() * 2);
        while (k < segments) {
          const run = Math.min(segments - k, 1 + Math.floor(rng() * (2 + cover * 4)));
          const s0 = 0.1 + k * step;
          const [ax, ay] = quadPoint(from, ctrl, tip, s0);
          const [bx, by] = quadPoint(from, ctrl, tip, s0 + run * step);
          ctx.beginPath();
          ctx.moveTo(ax, ay - 0.8);
          ctx.lineTo(bx, by - 0.8);
          ctx.stroke();
          k += run + (rng() < 0.25 + cover * 0.5 ? 0 : 1);
        }
      }
    }
  }
  ctx.restore();
}

/** 远景的小树剪影：几层三角形叠起来就够了，这个尺度上看不出枝条 */
function fir(ctx: Ctx, x: number, baseY: number, height: number, width: number, tiers: number): void {
  ctx.beginPath();
  for (let k = 0; k < tiers; k++) {
    const t0 = k / tiers;
    const t1 = (k + 1) / tiers;
    const halfWidth = width * 0.5 * (0.2 + 0.8 * t1);
    ctx.moveTo(x, baseY - height * (1 - t0 * 0.84));
    ctx.lineTo(x + halfWidth, baseY - height * (1 - t1 * 0.84));
    ctx.lineTo(x - halfWidth, baseY - height * (1 - t1 * 0.84));
    ctx.closePath();
  }
  ctx.fill();
}

/** 一根单独的松枝（前景用）：主枝是一条曲线，沿线向下方两侧生出针叶簇 */
function branch(ctx: Ctx, rng: Rng, from: Pt, ctrl: Pt, to: Pt, twig: number, color: string, alpha: number): void {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineCap = 'round';
  ctx.lineWidth = 3.4;
  ctx.beginPath();
  ctx.moveTo(from[0], from[1]);
  ctx.quadraticCurveTo(ctrl[0], ctrl[1], to[0], to[1]);
  ctx.stroke();
  ctx.lineWidth = 1.5;
  for (let s = 0.06; s < 1; s += 0.042) {
    const [px, py] = quadPoint(from, ctrl, to, s);
    const [qx, qy] = quadPoint(from, ctrl, to, s + 0.02);
    // 主枝的切向与法向：针叶簇沿「偏向下方」的那个法向伸出，并略顺着枝条的方向
    let tx = qx - px;
    let ty = qy - py;
    const len = Math.hypot(tx, ty) || 1;
    tx /= len;
    ty /= len;
    const side = -ty > 0 ? 1 : -1;
    const size = twig * (1 - s * 0.55) * (0.7 + rng() * 0.6);
    const dx = -ty * side * 0.86 + tx * 0.5;
    const dy = tx * side * 0.86 + ty * 0.5;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + dx * size, py + dy * size);
    ctx.stroke();
    // 针叶：从簇上再散出的几根短刺
    for (let k = 0; k < 3; k++) {
      const u = 0.35 + k * 0.25;
      const nx = px + dx * size * u;
      const ny = py + dy * size * u;
      ctx.beginPath();
      ctx.moveTo(nx, ny);
      ctx.lineTo(nx + dx * size * 0.34 + tx * size * (rng() - 0.5) * 0.7, ny + dy * size * 0.34 + size * 0.22);
      ctx.stroke();
    }
  }
  ctx.restore();
}

interface CurtainOptions {
  baseY: number;
  ampA: number;
  freqA: number;
  ampB: number;
  freqB: number;
  phase: number;
  /** 帘幕向上延伸的高度 */
  length: number;
  /** 每根光线的最大不透明度 */
  alpha: number;
  bottom: Rgb;
  mid: Rgb;
  top: Rgb;
  x0?: number;
  x1?: number;
}

/**
 * 一条极光帘幕。真实的极光是一束束竖直的光线：底端有一条亮而略带锯齿的下缘，往上逐渐弥散、变色。
 * 这里逐列画光柱，每列的下缘高度、长度、亮度都由几个频率的波动决定——
 * 低频形成整条帘幕的大折叠，中频形成一根根「射线」，高频形成下缘的细锯齿。
 * 两端用横向包络淡出，不会出现生硬的截断。
 */
function auroraCurtain(ctx: Ctx, c: CurtainOptions): void {
  const x0 = c.x0 ?? -20;
  const x1 = c.x1 ?? S + 20;
  const base = (x: number): number => c.baseY + c.ampA * Math.sin(x * c.freqA + c.phase) + c.ampB * Math.sin(x * c.freqB + c.phase * 1.7);
  const jag = (x: number): number => 5 * Math.sin(x * 0.19 + c.phase * 3) + 3.2 * Math.sin(x * 0.41 + 1.3) + 1.8 * Math.sin(x * 0.83 + 2.1);
  // 射线：中频条纹取三次方，于是亮的地方很窄、暗的地方很宽
  const ray = (x: number): number => 0.22 + 0.78 * Math.pow(0.5 + 0.5 * Math.sin(x * 0.071 + 2.2 * Math.sin(x * 0.013 + c.phase) + c.phase * 5), 3);
  const env = (x: number): number => smoothstep(x0, x0 + 120, x) * smoothstep(x1, x1 - 120, x);
  const reach = (x: number): number => c.length * (0.45 + 0.75 * (0.5 + 0.5 * Math.sin(x * 0.0043 + c.phase * 2.3))) * (0.7 + 0.5 * ray(x));

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (let x = x0; x <= x1; x += 1.5) {
    const y = base(x) + jag(x);
    const k = c.alpha * ray(x) * env(x);
    if (k < 0.002) continue;
    const len = reach(x);
    const g = ctx.createLinearGradient(0, y, 0, y - len);
    g.addColorStop(0, rgba(c.bottom, k * 1.25));
    g.addColorStop(0.03, rgba(c.bottom, k));
    g.addColorStop(0.22, rgba(c.mid, k * 0.62));
    g.addColorStop(0.6, rgba(c.mid, k * 0.24));
    g.addColorStop(1, rgba(c.top, 0));
    ctx.fillStyle = g;
    ctx.fillRect(x, y - len, 1.8, len);
  }
  // 上方弥散的光雾
  for (let x = x0; x < x1; x += 26) {
    spot(ctx, x, base(x) - c.length * 0.26, 74, c.length * 0.36, c.mid, c.alpha * 1.5 * ray(x) * env(x), 2.2);
  }
  // 下缘的辉光
  for (let x = x0; x < x1; x += 13) {
    spot(ctx, x, base(x) + jag(x), 24, 13, c.bottom, c.alpha * 1.9 * ray(x) * env(x), 2.0);
  }
  ctx.restore();
}

/** 起伏的雪丘 / 雪原：只构建路径，由调用方决定填充还是裁剪 */
function traceDrift(ctx: Ctx, yBase: number, amp: number, phase: number): void {
  const wob = (k: number): number => Math.sin(phase + k * 2.1);
  ctx.beginPath();
  ctx.moveTo(-10, S + 10);
  ctx.lineTo(-10, yBase + amp * wob(0));
  ctx.bezierCurveTo(
    S * 0.16, yBase - amp * (1.3 + wob(1) * 0.5),
    S * 0.36, yBase + amp * (1.1 + wob(2) * 0.4),
    S * 0.56, yBase + amp * wob(3),
  );
  ctx.bezierCurveTo(
    S * 0.72, yBase - amp * (0.9 + wob(4) * 0.4),
    S * 0.9, yBase + amp * (1.2 + wob(5) * 0.3),
    S + 10, yBase - amp * wob(6) * 0.6,
  );
  ctx.lineTo(S + 10, S + 10);
  ctx.closePath();
}

function snowflakes(ctx: Ctx, rng: Rng, layers: ReadonlyArray<readonly [number, number, number, number, number]>): void {
  for (const [count, rMin, rMax, aMin, aMax] of layers) {
    for (let i = 0; i < count; i++) {
      const x = rng() * S;
      const y = rng() * S;
      const r = rMin + rng() * (rMax - rMin);
      const a = aMin + rng() * (aMax - aMin);
      if (r > 3) {
        // 离镜头近的大雪片：边缘是柔的
        ctx.fillStyle = disc(ctx, x, y, r, `rgba(255,255,255,${a})`, 'rgba(240,246,255,0)');
      } else {
        ctx.fillStyle = `rgba(255,255,255,${a})`;
      }
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
    }
  }
}

/** 一串圣诞灯：电线是一条下垂的抛物线，灯泡垂在电线下方，各自带一团光晕 */
const LIGHTS: Rgb[] = [
  [255, 176, 76],
  [255, 96, 92],
  [110, 214, 255],
  [255, 224, 168],
  [255, 140, 60],
];

function lightString(ctx: Ctx, p0: Pt, p1: Pt, p2: Pt, count: number, r: number, alpha: number, sequence: readonly number[]): void {
  const at = (a: number, b: number, c: number, t: number): number => (1 - t) * (1 - t) * a + 2 * (1 - t) * t * b + t * t * c;
  const bulbs: Array<[number, number, Rgb]> = [];
  for (let i = 1; i < count; i++) {
    const t = i / count;
    bulbs.push([at(p0[0], p1[0], p2[0], t), at(p0[1], p1[1], p2[1], t) + r * 2.6, LIGHTS[sequence[i % sequence.length]]]);
  }
  ctx.save();
  // 电线与灯座是深色的，必须在 'lighter' 之外画
  ctx.strokeStyle = 'rgba(24,15,15,0.9)';
  ctx.lineWidth = Math.max(1.4, r * 0.26);
  ctx.beginPath();
  ctx.moveTo(p0[0], p0[1]);
  ctx.quadraticCurveTo(p1[0], p1[1], p2[0], p2[1]);
  ctx.stroke();
  ctx.fillStyle = '#1b1210';
  for (const [x, y] of bulbs) ctx.fillRect(x - r * 0.45, y - r * 2.3, r * 0.9, r * 1.6);
  ctx.globalCompositeOperation = 'lighter';
  for (const [x, y, color] of bulbs) {
    spot(ctx, x, y, r * 6.5, r * 6.5, color, alpha, 2.4);
    dot(ctx, x, y, r, color, 1);
    // 灯泡：中心偏白的过曝核心
    dot(ctx, x, y, r * 0.5, [255, 250, 236], 0.95);
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// 1. Aurora Night —— 极光之夜
// ---------------------------------------------------------------------------

function paintAuroraNight(ctx: Ctx, rng: Rng): void {
  fill(ctx, 0, 0, 0, S, [
    [0, '#01030f'],
    [0.4, '#040d26'],
    [0.7, '#08203f'],
    [0.86, '#0d3450'],
    [1, '#071a2e'],
  ]);
  spot(ctx, 450, 640, 700, 150, [40, 120, 140], 0.22, 2.2);
  stars(ctx, rng, 300, 600, 1.6, 1.0);

  // 三层帘幕：越高越淡越冷，最低的那条最亮
  auroraCurtain(ctx, { baseY: 215, ampA: 34, freqA: 0.0038, ampB: 14, freqB: 0.0105, phase: 3.1, length: 190, alpha: 0.07, bottom: [120, 235, 255], mid: [110, 200, 235], top: [170, 120, 255], x0: 110, x1: 900 });
  auroraCurtain(ctx, { baseY: 335, ampA: 42, freqA: 0.0047, ampB: 17, freqB: 0.0121, phase: 1.9, length: 250, alpha: 0.12, bottom: [110, 255, 215], mid: [80, 240, 190], top: [150, 120, 255], x0: -40, x1: 940 });
  auroraCurtain(ctx, { baseY: 478, ampA: 58, freqA: 0.0058, ampB: 22, freqB: 0.0143, phase: 0.4, length: 320, alpha: 0.2, bottom: [160, 255, 190], mid: [70, 250, 165], top: [140, 110, 255], x0: -40, x1: 940 });

  // 三层山：远山被极光染成青绿，越近越暗，最前面几乎是剪影
  mountain(ctx, { baseY: 660, height: 150, freq: 0.0062, sharp: 0.5, seed: 0.7, foot: [14, 40, 78], lit: [96, 206, 172], snowLine: 0.5, snowLit: [196, 240, 226], snowShade: [70, 150, 140] });
  ctx.fillStyle = linear(ctx, 0, 590, 0, 700, [
    [0, 'rgba(30,110,120,0)'],
    [1, 'rgba(30,110,120,0.28)'],
  ]);
  ctx.fillRect(0, 580, S, 130);
  mountain(ctx, { baseY: 728, height: 230, freq: 0.0041, sharp: 0.6, seed: 2.3, foot: [5, 18, 46], lit: [44, 124, 132], snowLine: 0.62, snowLit: [120, 190, 190], snowShade: [30, 90, 100] });
  mountain(ctx, { baseY: 806, height: 150, freq: 0.0036, sharp: 0.7, seed: 4.1, foot: [2, 7, 22], lit: [18, 54, 84], snowLine: 1.5 });
  // 最前面这层的山脚沉进暗处、一直铺到画面底部：冰岸的边缘有起伏，起伏之间不能露出天空的底色
  ctx.fillStyle = linear(ctx, 0, 786, 0, 830, [
    [0, 'rgba(2,7,22,0)'],
    [1, '#020716'],
  ]);
  ctx.fillRect(0, 786, S, S - 786);

  // 冰封的湖岸，极光在冰面上拉成竖向的倒影
  traceDrift(ctx, 830, 20, 0.8);
  ctx.fillStyle = linear(ctx, 0, 806, 0, S, [
    [0, '#0a1a34'],
    [1, '#030814'],
  ]);
  ctx.fill();
  for (const [x, rx, ry, a] of [
    [150, 16, 46, 0.1],
    [330, 22, 60, 0.14],
    [560, 14, 40, 0.09],
    [716, 19, 52, 0.11],
  ]) {
    spot(ctx, x, 870, rx, ry, [90, 255, 190], a, 1.8);
  }

  spruce(ctx, rng, 792, 892, 250, 150, { boughs: '#01040c' });
  spruce(ctx, rng, 684, 904, 150, 96, { boughs: '#020710' });
  spruce(ctx, rng, 64, 908, 132, 86, { boughs: '#01040c' });

  grain(ctx, rng, 3);
  vignette(ctx, 0.5);
}

// ---------------------------------------------------------------------------
// 2. First Snow —— 初雪
// ---------------------------------------------------------------------------

function paintFirstSnow(ctx: Ctx, rng: Rng): void {
  // 六张里唯一的亮调：柔和的月夜雪天
  fill(ctx, 0, 0, 0, S, [
    [0, '#101f44'],
    [0.4, '#264776'],
    [0.68, '#52729f'],
    [0.84, '#8aa3c6'],
    [1, '#a4b8d4'],
  ]);
  stars(ctx, rng, 60, 300, 0.9, 0.5);

  // 月亮：月海用柔边的光斑，而不是几个硬边的圆
  spot(ctx, 660, 182, 320, 320, [214, 228, 255], 0.42, 2.6);
  spot(ctx, 660, 182, 170, 170, [236, 242, 255], 0.32, 2.2);
  circle(ctx, 660, 182, 64, linear(ctx, 602, 130, 720, 234, [
    [0, '#fffef8'],
    [0.7, '#f6f3e4'],
    [1, '#e4e0cf'],
  ]));
  ctx.save();
  ctx.beginPath();
  ctx.arc(660, 182, 64, 0, TAU);
  ctx.clip();
  for (const [x, y, r, a] of [
    [642, 196, 30, 0.3],
    [680, 166, 24, 0.24],
    [670, 214, 18, 0.2],
    [634, 160, 14, 0.18],
    [692, 196, 11, 0.18],
  ]) {
    ctx.fillStyle = disc(ctx, x, y, r, `rgba(166,164,144,${a})`, 'rgba(166,164,144,0)');
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  ctx.fillStyle = linear(ctx, 660, 118, 660, 246, [
    [0, 'rgba(255,255,245,0.28)'],
    [1, 'rgba(150,150,140,0.12)'],
  ]);
  ctx.fillRect(590, 110, 140, 150);
  ctx.restore();
  lensFlare(ctx, 660, 182, 1);

  // 飘过月亮的薄云
  for (const [x, y, rx, ry, a] of [
    [610, 226, 230, 14, 0.32],
    [712, 142, 180, 9, 0.24],
    [486, 172, 160, 7, 0.18],
    [790, 250, 150, 6, 0.16],
  ]) {
    spot(ctx, x, y, rx, ry, [226, 234, 250], a, 1.7, 'source-over');
  }

  // 远山：蒙在雾里的两层。只是淡淡的两片蓝灰剪影，只在高处留一点初雪——
  // 山体上半截全白、山脚一条深色横带的话，远看像白色台地而不像山
  mountain(ctx, { baseY: 598, height: 112, freq: 0.0062, sharp: 0.5, seed: 1.4, foot: [92, 114, 154], lit: [128, 150, 190], snowLine: 0.82, snowLit: [232, 240, 252], snowShade: [150, 170, 206] });
  ctx.fillStyle = linear(ctx, 0, 526, 0, 628, [
    [0, 'rgba(172,192,224,0)'],
    [1, 'rgba(180,198,226,0.72)'],
  ]);
  ctx.fillRect(0, 500, S, 140);
  mountain(ctx, { baseY: 646, height: 150, freq: 0.0046, sharp: 0.6, seed: 3.6, foot: [58, 82, 124], lit: [104, 130, 172], snowLine: 0.84, snowLit: [232, 240, 252], snowShade: [150, 170, 206] });
  ctx.fillStyle = linear(ctx, 0, 566, 0, 672, [
    [0, 'rgba(172,192,224,0)'],
    [1, 'rgba(182,200,228,0.6)'],
  ]);
  ctx.fillRect(0, 540, S, 140);

  // 雪丘：由远及近越来越亮，背光的一侧沉入蓝影；雪面上有风吹出的细纹
  const drifts: Array<[number, number, number, Stops]> = [
    [684, 26, 0.4, [[0, '#b9cbe6'], [1, '#cbd9ee']]],
    [752, 34, 2.1, [[0, '#d5e0f3'], [1, '#e2eaf8']]],
    [838, 30, 4.0, [[0, '#e9effb'], [1, '#f7faff']]],
  ];
  for (const [y, amp, phase, stops] of drifts) {
    traceDrift(ctx, y, amp, phase);
    ctx.fillStyle = linear(ctx, 0, y - amp * 1.5, 0, S, stops);
    ctx.fill();
    ctx.save();
    traceDrift(ctx, y, amp, phase);
    ctx.clip();
    spot(ctx, 200 + phase * 60, y + 34, 280, 44, [108, 136, 190], 0.4, 1.7, 'source-over');
    spot(ctx, 720 - phase * 30, y + 60, 320, 50, [112, 140, 194], 0.32, 1.7, 'source-over');
    ctx.restore();
  }
  ctx.save();
  ctx.lineCap = 'round';
  for (let i = 0; i < 9; i++) {
    const y = 770 + rng() * 120;
    const x = 60 + rng() * 700;
    const len = 90 + rng() * 190;
    ctx.strokeStyle = `rgba(255,255,255,${0.2 + rng() * 0.25})`;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + len * 0.5, y - 5 - rng() * 4, x + len, y + 1);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(124,152,204,0.26)';
    ctx.beginPath();
    ctx.moveTo(x, y + 2.4);
    ctx.quadraticCurveTo(x + len * 0.5, y - 2.6, x + len, y + 3.4);
    ctx.stroke();
  }
  ctx.restore();

  // 孤松的影子（月亮在右上，影子拖向左下），然后是树本身
  poly(
    ctx,
    [
      [352, 782],
      [366, 804],
      [66, 882],
      [190, 838],
    ],
    linear(ctx, 340, 786, 70, 866, [
      [0, 'rgba(92,118,174,0.55)'],
      [1, 'rgba(92,118,174,0)'],
    ]),
  );
  spruce(
    ctx,
    rng,
    330,
    794,
    474,
    272,
    {
      boughs: linear(ctx, 0, 320, 0, 794, [
        [0, '#0a1530'],
        [1, '#172b52'],
      ]),
      snow: 'rgba(238,244,255,0.95)',
      trunk: '#0a1228',
    },
  );

  snowflakes(ctx, rng, [
    [170, 0.7, 1.5, 0.3, 0.6],
    [90, 1.5, 2.6, 0.6, 0.95],
    [24, 3.2, 6.5, 0.45, 0.9],
  ]);
  grain(ctx, rng, 2.5);
  vignette(ctx, 0.28);
}

// ---------------------------------------------------------------------------
// 3. Cozy Lights —— 暖灯
// ---------------------------------------------------------------------------

function paintCozyLights(ctx: Ctx, rng: Rng): void {
  fill(ctx, 0, 0, 0, S, [
    [0, '#1d1319'],
    [0.6, '#140c10'],
    [1, '#090508'],
  ]);
  spot(ctx, 420, 380, 640, 560, [130, 70, 48], 0.62, 2.2);
  spot(ctx, 700, 240, 420, 380, [90, 50, 40], 0.36, 2.2);

  // 以暖金为主，红与青只做点缀
  const warm = [0, 0, 0, 3, 0, 4, 2, 3];
  const pick = (): Rgb => LIGHTS[warm[Math.floor(rng() * warm.length)]];

  // 远景：小而碎的光点
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 84; i++) bokeh(ctx, rng() * S, rng() * S * 0.96, 7 + rng() * 15, pick(), 0.14 + rng() * 0.22);
  ctx.restore();

  // 三条灯串：一条近而清楚，两条又远又小。画面只拍到它们的一部分，像是窗外或屋檐下的节日彩灯
  lightString(ctx, [-30, 236], [450, 560], [930, 186], 26, 8, 0.42, [0, 1, 0, 3, 0, 2]);
  lightString(ctx, [110, -24], [380, 300], [900, 56], 22, 4.5, 0.26, [3, 0, 4, 0]);
  lightString(ctx, [-40, 420], [300, 640], [700, 330], 16, 3.2, 0.18, [4, 0, 3, 0]);

  // 中景：清楚能看出是圆盘的散景
  const discs: Array<[number, number, number, Rgb]> = [];
  for (let i = 0; i < 24; i++) discs.push([rng() * S, rng() * S * 0.92, 30 + rng() * 38, pick()]);
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const [x, y, r, c] of discs) bokeh(ctx, x, y, r, c, 0.26 + rng() * 0.24);
  ctx.restore();

  // 下半部分是暗下去的桌面 / 窗台
  ctx.fillStyle = linear(ctx, 0, 650, 0, S, [
    [0, 'rgba(9,5,8,0)'],
    [0.3, 'rgba(9,5,8,0.74)'],
    [1, 'rgba(6,3,6,0.96)'],
  ]);
  ctx.fillRect(0, 640, S, S - 640);

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  // 灯光在桌面上的倒影：竖向拉长的柔光，而不是一条硬边的光柱
  const reflections: Array<[number, number, number, Rgb, number]> = [
    [214, 20, 78, LIGHTS[0], 0.2],
    [426, 26, 98, LIGHTS[1], 0.17],
    [642, 18, 70, LIGHTS[2], 0.15],
    [792, 22, 88, LIGHTS[3], 0.19],
  ];
  for (const [x, rx, ry, c, a] of reflections) {
    spot(ctx, x, 766, rx, ry, c, a, 1.8);
  }
  // 最亮的几个光斑留一个过曝的小白点
  for (const [x, y, r] of discs.slice(0, 6)) dot(ctx, x, y, r * 0.11, [255, 250, 240], 0.9 * Math.min(1, r / 50));
  // 近景：几乎化开的大光斑
  for (let i = 0; i < 7; i++) bokeh(ctx, rng() * S, rng() * S, 96 + rng() * 70, pick(), 0.07 + rng() * 0.08);
  ctx.restore();

  // 前景：从左下角伸进来的一根松枝。它身后先垫一团失焦的暖光，深色的枝条才显得出剪影；
  // 再画一层错位的淡影和一道偏暖的边光，看起来是失焦的、被上方的灯照亮的
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  bokeh(ctx, 190, 850, 150, LIGHTS[0], 0.2);
  bokeh(ctx, 60, 780, 96, LIGHTS[1], 0.12);
  ctx.restore();
  branch(ctx, rng, [-30, 912], [150, 790], [440, 716], 44, '#6a4230', 0.34);
  branch(ctx, rng, [-30, 916], [150, 794], [440, 720], 44, '#2a1c1a', 0.3);
  branch(ctx, rng, [-30, 912], [150, 790], [440, 716], 44, '#0a0608', 0.92);

  grain(ctx, rng, 4);
  vignette(ctx, 0.52);
}

// ---------------------------------------------------------------------------
// 4. Gift Box —— 礼物
// ---------------------------------------------------------------------------

function paintGiftBox(ctx: Ctx, rng: Rng): void {
  fill(ctx, 0, 0, 0, S, [
    [0, '#13264e'],
    [0.55, '#0b1a3a'],
    [1, '#040b1f'],
  ]);
  spot(ctx, 450, 260, 540, 340, [60, 110, 190], 0.28, 2.2);

  // 背景里的节日彩灯与散景：礼物是放在树下拍的
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  lightString(ctx, [-40, 120], [420, 300], [940, 96], 24, 5, 0.24, [0, 1, 3, 0, 2]);
  for (let i = 0; i < 18; i++) bokeh(ctx, rng() * S, rng() * 520, 22 + rng() * 46, i % 5 === 2 ? LIGHTS[2] : LIGHTS[i % 2], 0.07 + rng() * 0.09);
  for (let i = 0; i < 50; i++) mote(ctx, rng() * S, rng() * S, 3 + rng() * 5, [255, 226, 170], 0.3 + rng() * 0.5, 2.6);
  ctx.restore();

  // 桌面：不画一条硬边的地平线，只是画面往下渐暗，再由盒子底下的接触阴影把它「放」在桌面上
  ctx.fillStyle = linear(ctx, 0, 560, 0, S, [
    [0, 'rgba(14,27,58,0)'],
    [0.5, 'rgba(13,25,54,0.72)'],
    [1, '#050d24'],
  ]);
  ctx.fillRect(0, 560, S, S - 560);
  spot(ctx, 450, 760, 440, 90, [255, 120, 120], 0.14, 2.2);

  // 等轴测：u 轴指向右下，v 轴指向左下，z 向上。盒子拍的是特写——底边落在画面之外
  const W = 400;
  const D = 244;
  const H = 268;
  const iso = (u: number, v: number, z: number): Pt => [450 + (u - v) * 0.866, 418 + (u + v) * 0.5 - (z - H)];
  const w = W / 2;
  const d = D / 2;
  /** 缎带半宽 */
  const rb = 31;
  /** 盖子比盒身宽出的量 */
  const e = 16;
  /** 盖子厚度 */
  const lidT = 26;
  const zTop = H + lidT;

  // 缎带的颜色：宽度方向上「暗—亮—暗」，中间是一道细而亮的高光
  const satin: Stops = [
    [0, '#a87318'],
    [0.12, '#d8a83e'],
    [0.46, '#f6d472'],
    [0.5, '#fff0b4'],
    [0.54, '#f6d472'],
    [0.88, '#d8a83e'],
    [1, '#a87318'],
  ];
  const satinDim: Stops = [
    [0, '#8a5f14'],
    [0.12, '#b8882c'],
    [0.46, '#dcb558'],
    [0.5, '#f3d684'],
    [0.54, '#dcb558'],
    [0.88, '#b8882c'],
    [1, '#8a5f14'],
  ];
  /** 沿 a → b 的渐变，色标位置由 stops 给出 */
  const between = (a: Pt, b: Pt, stops: Stops): CanvasGradient => linear(ctx, a[0], a[1], b[0], b[1], stops);
  /** 沿 a → b 的渐变，颜色等距分布 */
  const shade = (a: Pt, b: Pt, colors: readonly string[]): CanvasGradient =>
    between(a, b, colors.map((color, i) => [i / Math.max(1, colors.length - 1), color] as const));
  const red = {
    front: ['#d2334c', '#a81c31'],
    side: ['#8e1526', '#670c1b'],
    lidFront: ['#aa1f35', '#8a1426'],
    lidSide: ['#70101f', '#540a15'],
    top: ['#f2586e', '#c92a42'],
  };

  /**
   * 天鹅绒质感：面的中央略亮、四边沉下去（绒面立在边缘逆光处才亮，平面上看是边缘发暗），
   * 再撒上细碎的绒点——纯色渐变的面再平滑也只是矢量图，有了这层细颗粒才像布
   */
  const velvet = (corners: Pt[], strength: number): void => {
    const cx = corners.reduce((sum, p) => sum + p[0], 0) / corners.length;
    const cy = corners.reduce((sum, p) => sum + p[1], 0) / corners.length;
    const radius = Math.max(...corners.map((p) => Math.hypot(p[0] - cx, p[1] - cy)));
    ctx.save();
    clipPoly(ctx, corners);
    ctx.fillStyle = disc(ctx, cx, cy, radius, `rgba(255,205,200,${0.1 * strength})`, `rgba(30,2,10,${0.5 * strength})`);
    ctx.fillRect(0, 0, S, S);
    // 绒点：亮与暗各撒一层
    const fleece: Array<[string, number]> = [
      [`rgba(255,214,206,${0.07 * strength})`, 900],
      [`rgba(36,2,12,${0.09 * strength})`, 900],
    ];
    for (const [style, count] of fleece) {
      ctx.fillStyle = style;
      for (let i = 0; i < count; i++) {
        ctx.fillRect(cx + (rng() - 0.5) * radius * 2, cy + (rng() - 0.5) * radius * 2, 1.4, 1.4);
      }
    }
    ctx.restore();
  };

  // 接触阴影：贴合盒底的菱形
  ctx.save();
  ctx.translate(450, 674);
  ctx.transform(0.866, 0.5, -0.866, 0.5, 0, 0);
  ctx.scale(w + 40, d + 40);
  ctx.fillStyle = disc(ctx, 0, 0, 1, 'rgba(0,0,0,0.7)', 'rgba(0,0,0,0)');
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();

  // 盒身：右面背光，前面受光
  const bodyFront: Pt[] = [iso(-w, d, 0), iso(w, d, 0), iso(w, d, H), iso(-w, d, H)];
  const bodySide: Pt[] = [iso(w, d, 0), iso(w, -d, 0), iso(w, -d, H), iso(w, d, H)];
  poly(ctx, bodySide, shade(iso(w, d, 0), iso(w, -d, H), red.side));
  poly(ctx, bodyFront, shade(iso(-w, d, H), iso(w, d, 0), red.front));
  velvet(bodySide, 1);
  velvet(bodyFront, 0.7);

  // 缎带：前面与右面的竖条（一直包过盖子的侧面）
  poly(ctx, [iso(-rb, d, 0), iso(rb, d, 0), iso(rb, d, H), iso(-rb, d, H)], between(iso(-rb, d, 0), iso(rb, d, 0), satin));
  poly(ctx, [iso(w, rb, 0), iso(w, -rb, 0), iso(w, -rb, H), iso(w, rb, H)], between(iso(w, rb, 0), iso(w, -rb, 0), satinDim));

  /** 贴着一条斜边向「屏幕下方」渐隐的暗带：盖子压在盒身上的投影 */
  const shadeBelowEdge = (a: Pt, b: Pt, depth: number, alpha: number): CanvasGradient => {
    const nx = -(b[1] - a[1]);
    const ny = b[0] - a[0];
    const len = Math.hypot(nx, ny) || 1;
    // 法向量取指向屏幕下方的那个
    const dir = ny > 0 ? 1 : -1;
    const mx = (a[0] + b[0]) / 2;
    const my = (a[1] + b[1]) / 2;
    return linear(ctx, mx, my, mx + (nx / len) * depth * dir, my + (ny / len) * depth * dir, [
      [0, `rgba(24,3,9,${alpha})`],
      [1, 'rgba(24,3,9,0)'],
    ]);
  };
  for (const [face, a, b, alpha] of [
    [bodyFront, iso(-w, d, H), iso(w, d, H), 0.46],
    [bodySide, iso(w, d, H), iso(w, -d, H), 0.55],
  ] as const) {
    ctx.save();
    clipPoly(ctx, face);
    ctx.fillStyle = shadeBelowEdge(a, b, 34, alpha);
    ctx.fillRect(0, 0, S, S);
    ctx.restore();
  }

  // 盖子：两个侧面 + 顶面
  const lidFront: Pt[] = [iso(-w - e, d + e, H), iso(w + e, d + e, H), iso(w + e, d + e, zTop), iso(-w - e, d + e, zTop)];
  const lidSide: Pt[] = [iso(w + e, d + e, H), iso(w + e, -d - e, H), iso(w + e, -d - e, zTop), iso(w + e, d + e, zTop)];
  const lidTop: Pt[] = [iso(-w - e, -d - e, zTop), iso(w + e, -d - e, zTop), iso(w + e, d + e, zTop), iso(-w - e, d + e, zTop)];
  poly(ctx, lidFront, shade(iso(-w - e, d + e, H), iso(w + e, d + e, zTop), red.lidFront));
  poly(ctx, lidSide, shade(iso(w + e, d + e, H), iso(w + e, -d - e, zTop), red.lidSide));
  poly(ctx, lidTop, shade(iso(-w - e, -d - e, zTop), iso(w + e, d + e, zTop), red.top));
  velvet(lidTop, 0.9);

  // 盖侧面的缎带，以及顶面的十字（先铺沿 v 的那条，再压上沿 u 的那条）
  poly(ctx, [iso(-rb, d + e, H), iso(rb, d + e, H), iso(rb, d + e, zTop), iso(-rb, d + e, zTop)], between(iso(-rb, d + e, H), iso(rb, d + e, H), satin));
  poly(ctx, [iso(w + e, rb, H), iso(w + e, -rb, H), iso(w + e, -rb, zTop), iso(w + e, rb, zTop)], between(iso(w + e, rb, H), iso(w + e, -rb, H), satinDim));
  poly(ctx, [iso(-rb, -d - e, zTop), iso(rb, -d - e, zTop), iso(rb, d + e, zTop), iso(-rb, d + e, zTop)], between(iso(rb, -d - e, zTop), iso(-rb, d + e, zTop), satinDim));
  const ribbonU: Pt[] = [iso(-w - e, -rb, zTop), iso(w + e, -rb, zTop), iso(w + e, rb, zTop), iso(-w - e, rb, zTop)];
  poly(ctx, ribbonU, between(iso(-w - e, rb, zTop), iso(w + e, -rb, zTop), satin));

  // 缎带两条边缘的暗线（厚度造成的）与顶面的光泽
  const stroke = (a: Pt, b: Pt, style: string, width: number): void => {
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.stroke();
  };
  stroke(iso(-w - e, -rb, zTop), iso(w + e, -rb, zTop), 'rgba(110,70,10,0.55)', 1.4);
  stroke(iso(-w - e, rb, zTop), iso(w + e, rb, zTop), 'rgba(110,70,10,0.55)', 1.4);
  stroke(iso(-rb, -d - e, zTop), iso(-rb, d + e, zTop), 'rgba(110,70,10,0.5)', 1.4);
  stroke(iso(rb, -d - e, zTop), iso(rb, d + e, zTop), 'rgba(110,70,10,0.5)', 1.4);
  ctx.save();
  clipPoly(ctx, lidTop);
  ctx.globalCompositeOperation = 'lighter';
  ctx.fillStyle = linear(ctx, 260, 150, 660, 430, [
    [0, 'rgba(255,225,220,0.26)'],
    [0.5, 'rgba(255,225,220,0.04)'],
    [1, 'rgba(255,225,220,0)'],
  ]);
  ctx.fillRect(0, 0, S, S);
  ctx.restore();

  // 棱线与轮廓光（环境里的极光带来的冷色反光）
  stroke(iso(w + e, d + e, zTop), iso(w + e, -d - e, zTop), 'rgba(150,232,255,0.5)', 2.2);
  stroke(iso(w, -d, 0), iso(w, -d, H), 'rgba(150,232,255,0.34)', 2);
  stroke(iso(w, d, 0), iso(w, d, H), 'rgba(40,4,10,0.5)', 1.2);
  stroke(iso(-w - e, d + e, H), iso(-w - e, -d - e, zTop), 'rgba(40,4,10,0.5)', 1.2);
  stroke(iso(w + e, -d - e, H), iso(w + e, -d - e, zTop), 'rgba(40,4,10,0.5)', 1.2);

  // ---- 蝴蝶结：两条垂尾 → 左右两个环 → 中心结 ----
  const [kx, ky] = iso(0, 0, zTop);
  /**
   * 沿一条二次曲线铺开的缎带：宽度从 w0 渐变到 w1，末端剪成燕尾。
   * 返回完整的轮廓，以及左右两条边线（描边用）
   */
  const ribbon = (from: Pt, ctrl: Pt, to: Pt, w0: number, w1: number): { outline: Pt[]; edges: Pt[][] } => {
    const left: Pt[] = [];
    const right: Pt[] = [];
    const steps = 22;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const [px, py] = quadPoint(from, ctrl, to, t);
      // 切向取解析导数：末端的差分为零，缎带的头会被捏成一个尖
      const tx = 2 * (1 - t) * (ctrl[0] - from[0]) + 2 * t * (to[0] - ctrl[0]);
      const ty = 2 * (1 - t) * (ctrl[1] - from[1]) + 2 * t * (to[1] - ctrl[1]);
      const len = Math.hypot(tx, ty) || 1;
      const half = (w0 + (w1 - w0) * t) / 2;
      left.push([px - (ty / len) * half, py + (tx / len) * half]);
      right.push([px + (ty / len) * half, py - (tx / len) * half]);
    }
    const notch = quadPoint(from, ctrl, to, 0.86);
    return { outline: [...left, notch, ...right.reverse()], edges: [left, right] };
  };
  // 两条尾巴从结下钻出来，朝着观众的方向垂落、各自向外甩开，末端剪成燕尾。
  // 不能顺着顶面十字缎带的方向走——那会正好叠在缎带上，看上去只是十字的一部分
  for (const dir of [-1, 1] as const) {
    const from: Pt = [kx + dir * 6, ky - 6];
    const ctrl: Pt = [kx + dir * 30, ky + 70];
    const to: Pt = [kx + dir * 80, ky + 128];
    const { outline, edges } = ribbon(from, ctrl, to, 34, 50);
    // 投在盖面上的影子：两层错开的半透明轮廓，代替这里用不了的模糊
    for (const [ox, oy, alpha] of [
      [7, 9, 0.13],
      [3, 4, 0.2],
    ] as const) {
      poly(
        ctx,
        outline.map(([px, py]): Pt => [px + ox, py + oy]),
        `rgba(40,4,10,${alpha})`,
      );
    }
    // 结的附近被两个环挡着光，越往外越亮
    poly(
      ctx,
      outline,
      linear(ctx, from[0], from[1], to[0], to[1], [
        [0, '#8a5f14'],
        [0.45, '#c89a34'],
        [1, '#f0d47c'],
      ]),
    );
    // 中间一道细而亮的高光（缎面只在某个角度反光），两侧压一道暗边表示厚度
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(255,244,190,0.62)';
    ctx.lineWidth = 5;
    ctx.beginPath();
    const mid = quadPoint(from, ctrl, to, 0.2);
    ctx.moveTo(mid[0] - dir * 4, mid[1]);
    ctx.quadraticCurveTo(ctrl[0] - dir * 5, ctrl[1], to[0] - dir * 9, to[1] - 12);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(96,58,8,0.5)';
    ctx.lineWidth = 1.6;
    for (const edge of edges) {
      ctx.beginPath();
      edge.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
      ctx.stroke();
    }
    ctx.restore();
  }
  /**
   * 一个缎带环。缎带绕一圈再回到结上，从斜上方看是一片「叶子」的形状：
   * 根部窄、远端圆，中间只拉开一道窄缝（叶子里的孔）。上缘朝上受光、下缘背光。
   */
  const bow = (dir: -1 | 1): void => {
    ctx.save();
    ctx.translate(kx, ky - 14);
    // 叶子在局部坐标里朝 −x 伸展；旋转正角是顺时针，于是 dir = 1 时翘向左上，dir = −1（再镜像）时翘向右上
    ctx.rotate(dir * 0.6);
    ctx.scale(dir, 1);
    ctx.fillStyle = linear(ctx, 0, -52, 0, 44, [
      [0, '#ffefa6'],
      [0.34, '#eec458'],
      [0.62, '#c48f2a'],
      [1, '#8f6017'],
    ]);
    ctx.beginPath();
    ctx.moveTo(-6, -9);
    ctx.bezierCurveTo(-34, -52, -104, -58, -130, -14);
    ctx.bezierCurveTo(-142, 8, -112, 34, -66, 30);
    ctx.bezierCurveTo(-34, 27, -12, 16, -6, 9);
    ctx.closePath();
    ctx.fill();
    // 孔：缎带在环里折返处露出的窄缝，透出下面偏暗的顶面
    ctx.fillStyle = '#6e0f20';
    ctx.beginPath();
    ctx.ellipse(-82, -8, 30, 8, -0.12, 0, TAU);
    ctx.fill();
    // 孔的下沿：折返回来的那段缎带处在阴影里
    ctx.strokeStyle = 'rgba(70,42,6,0.55)';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.ellipse(-82, -7, 30, 9, -0.12, 0.1, Math.PI - 0.1);
    ctx.stroke();
    // 上缘的弧形高光，以及叶子下缘整片的暗面
    ctx.strokeStyle = 'rgba(255,250,218,0.8)';
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-20, -20);
    ctx.bezierCurveTo(-46, -44, -98, -48, -122, -18);
    ctx.stroke();
    ctx.fillStyle = 'rgba(90,54,8,0.26)';
    ctx.beginPath();
    ctx.moveTo(-14, 14);
    ctx.bezierCurveTo(-44, 32, -104, 36, -124, 12);
    ctx.bezierCurveTo(-100, 30, -44, 26, -14, 14);
    ctx.closePath();
    ctx.fill();
    // 从结根向环里散开的褶皱
    ctx.strokeStyle = 'rgba(120,76,14,0.42)';
    ctx.lineWidth = 2;
    for (const [x1, y1, x2, y2] of [
      [-12, -8, -48, -14],
      [-12, 0, -52, 2],
      [-12, 8, -46, 16],
    ]) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo((x1 + x2) / 2, (y1 + y2) / 2 - 4, x2, y2);
      ctx.stroke();
    }
    ctx.restore();
  };
  bow(-1);
  bow(1);
  // 中心结
  ctx.fillStyle = linear(ctx, kx - 20, ky - 42, kx + 20, ky + 4, [
    [0, '#fff0ae'],
    [0.5, '#e6b848'],
    [1, '#a8751c'],
  ]);
  ctx.beginPath();
  ctx.ellipse(kx, ky - 14, 21, 27, 0, 0, TAU);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,250,220,0.7)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.ellipse(kx, ky - 16, 13, 18, 0, Math.PI * 1.1, Math.PI * 1.9);
  ctx.stroke();

  // 盒子上的闪粉
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const glints: Array<[Pt, number]> = [
    [iso(-160, 150, 110), 16],
    [iso(w + e, -60, H + 13), 13],
    [iso(rb, d + e, zTop), 11],
  ];
  for (const [[gx, gy], r] of glints) {
    sparkle(ctx, gx, gy, r, [255, 244, 214], 0.85);
  }
  for (let i = 0; i < 18; i++) {
    const p = rng() < 0.5 ? iso(-w + rng() * W, d, rng() * H) : iso(w, -d + rng() * D, rng() * H);
    mote(ctx, p[0], p[1], 4 + rng() * 4, [255, 236, 190], 0.35 + rng() * 0.4, 2.6);
  }
  ctx.restore();

  grain(ctx, rng, 3);
  vignette(ctx, 0.46);
}

// ---------------------------------------------------------------------------
// 5. Starry Tree —— 星树
// ---------------------------------------------------------------------------

function paintStarryTree(ctx: Ctx, rng: Rng): void {
  fill(ctx, 0, 0, 0, S, [
    [0, '#050c24'],
    [0.55, '#0a1a44'],
    [1, '#060e28'],
  ]);
  spot(ctx, 450, 520, 520, 560, [50, 110, 200], 0.32, 2.2);
  // 一条斜过天幕的银河
  ctx.save();
  ctx.translate(450, 400);
  ctx.rotate(-0.5);
  spot(ctx, 0, 0, 620, 120, [96, 124, 200], 0.2, 2.0);
  spot(ctx, 0, 0, 420, 60, [150, 170, 230], 0.1, 2.0);
  ctx.restore();
  stars(ctx, rng, 150, S, 1.2, 0.7);

  const top = 122;
  const bottom = 742;
  const cx = 450;
  const tiers = 7;
  /** 与粒子树的包络一致：h = 0 树底，h = 1 树顶 */
  const radiusAt = (h: number): number => 292 * Math.pow(1 - h, 0.92) + 8;
  const silver: Rgb = [244, 248, 255];
  const ice: Rgb = [150, 212, 255];
  const deep: Rgb = [96, 164, 255];
  const gold: Rgb = [255, 210, 122];
  const mint: Rgb = [90, 255, 215];

  // 树干
  ctx.fillStyle = linear(ctx, 428, 0, 472, 0, [
    [0, '#2e1c10'],
    [0.5, '#62412a'],
    [1, '#2e1c10'],
  ]);
  ctx.fillRect(430, 738, 40, 62);

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';

  // 树体内部只留稀疏的微光，树是通透的
  for (let i = 0; i < 800; i++) {
    const h = rng();
    const r = radiusAt(h) * Math.sqrt(rng()) * 0.92;
    mote(ctx, cx + (rng() * 2 - 1) * r, top + (bottom - top) * h, 1.6 + rng() * 2.4, rng() < 0.6 ? deep : ice, 0.12 + rng() * 0.24, 2.6);
  }

  // 裙边：粒子沿每一层的外缘聚集，枝梢越靠外越下垂。这是树的主体，要密、要亮
  for (let k = 0; k < tiers; k++) {
    const hBottom = k / tiers;
    const hTop = (k + 1) / tiers;
    const yLow = top + (bottom - top) * hBottom;
    const yHigh = top + (bottom - top) * hTop;
    const rOut = radiusAt(hBottom);
    for (let i = 0; i < 340; i++) {
      const s = 0.4 + 0.6 * Math.pow(rng(), 0.3);
      const x = cx + (rng() * 2 - 1) * rOut * s;
      const y = lerp(yHigh, yLow, Math.pow(s, 2.1)) + (rng() - 0.5) * 7;
      const kind = rng();
      const color = kind < 0.05 ? gold : kind < 0.5 ? silver : ice;
      mote(ctx, x, y, 2.2 + rng() * 4.6, color, 0.4 + rng() * 0.6, 2.3);
    }
    // 每层外缘的两颗金色装饰
    for (const side of [-1, 1]) {
      const x = cx + side * rOut * (0.62 + rng() * 0.3);
      const y = lerp(yHigh, yLow, 0.72);
      mote(ctx, x, y, 22, gold, 0.75, 2.0);
      dot(ctx, x, y, 4.6, [255, 240, 200]);
    }
  }

  // 螺旋光带：三条绕树而上的青色光点链，转到前面的更亮。点与点之间留出间隙——是「一串光点」而不是一根线
  for (let strand = 0; strand < 3; strand++) {
    const phase = (strand / 3) * TAU;
    const count = 150;
    for (let i = 0; i < count; i++) {
      const t = 0.1 + (0.7 * i) / (count - 1);
      const angle = phase + TAU * 5.5 * t;
      const x = cx + Math.cos(angle) * (radiusAt(t) * 0.97 + 6);
      const y = top + (bottom - top) * t;
      const facing = 0.5 + 0.5 * Math.sin(angle);
      mote(ctx, x, y, 3.4 + facing * 3, mint, 0.26 + facing * 0.5, 2.2);
    }
  }

  // 地面的光晕与上升的余烬
  spot(ctx, cx, 804, 340, 46, [130, 220, 255], 0.36, 2.0);
  for (let i = 0; i < 50; i++) {
    const h = 0.08 + rng() * 0.86;
    const side = rng() < 0.5 ? -1 : 1;
    const x = cx + side * (radiusAt(h) + 24 + rng() * 120);
    const y = top + (bottom - top) * h + (rng() - 0.5) * 60;
    mote(ctx, x, y, 3 + rng() * 4.5, rng() < 0.6 ? gold : mint, 0.3 + rng() * 0.45, 2.6);
  }
  // 前景失焦的大光点，拉开前后层次
  for (let i = 0; i < 10; i++) {
    const left = i % 2 === 0;
    mote(ctx, cx + (left ? -1 : 1) * (250 + rng() * 220), 620 + rng() * 280, 60 + rng() * 60, ice, 0.08 + rng() * 0.05, 2.0);
  }

  // 树顶的星
  const sx = cx;
  const sy = top - 30;
  mote(ctx, sx, sy, 210, gold, 0.34, 2.6);
  mote(ctx, sx, sy, 92, [255, 240, 200], 0.8, 2.2);
  for (const [angle, len, wdt, alpha] of [
    [0, 150, 3.2, 1],
    [Math.PI / 2, 112, 2.8, 0.95],
    [Math.PI / 4, 50, 2.0, 0.8],
    [-Math.PI / 4, 50, 2.0, 0.8],
  ]) {
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(angle);
    const g = ctx.createLinearGradient(0, -len, 0, len);
    g.addColorStop(0, rgba([255, 246, 214], 0));
    g.addColorStop(0.5, rgba([255, 248, 224], alpha));
    g.addColorStop(1, rgba([255, 246, 214], 0));
    poly(ctx, [[0, -len], [wdt, 0], [0, len], [-wdt, 0]], g);
    ctx.restore();
  }
  dot(ctx, sx, sy, 9, [255, 253, 244]);
  ctx.restore();

  grain(ctx, rng, 3);
  vignette(ctx, 0.46);
}

// ---------------------------------------------------------------------------
// 6. Winter Cabin —— 冬屋
// ---------------------------------------------------------------------------

function paintWinterCabin(ctx: Ctx, rng: Rng): void {
  // 暮色：上方是深蓝，地平线（y ≈ 616）附近留一道将暗未暗的亮带
  const horizon = 616;
  fill(ctx, 0, 0, 0, S, [
    [0, '#071332'],
    [0.35, '#15325f'],
    [0.6, '#2f5685'],
    [0.72, '#6f8fb6'],
    [horizon / S, '#a2b6d0'],
    [1, '#a2b6d0'],
  ]);
  auroraCurtain(ctx, { baseY: 262, ampA: 34, freqA: 0.0044, ampB: 13, freqB: 0.0117, phase: 2.2, length: 200, alpha: 0.075, bottom: [120, 255, 210], mid: [80, 220, 190], top: [140, 120, 255], x0: 60, x1: 900 });
  stars(ctx, rng, 90, 360, 1.0, 0.6);

  mountain(ctx, { baseY: horizon + 6, height: 130, freq: 0.0052, sharp: 0.45, seed: 1.1, foot: [40, 62, 100], lit: [110, 140, 176], snowLine: 0.25 });
  ctx.fillStyle = linear(ctx, 0, 548, 0, horizon + 8, [
    [0, 'rgba(176,196,222,0)'],
    [1, 'rgba(182,200,226,0.82)'],
  ]);
  ctx.fillRect(0, 530, S, 100);

  // 远处的松林：两层，越近越高越深
  ctx.fillStyle = '#2a4469';
  for (let x = -14; x < S + 14; x += 17 + rng() * 20) {
    const height = 36 + rng() * 28;
    fir(ctx, x, horizon + 10 + rng() * 6, height, height * 0.62, 4);
  }
  ctx.fillStyle = '#182e54';
  for (let x = -14; x < S + 14; x += 22 + rng() * 26) {
    const height = 60 + rng() * 48;
    fir(ctx, x, horizon + 30 + rng() * 8, height, height * 0.6, 4);
  }

  // 雪地
  ctx.fillStyle = linear(ctx, 0, horizon + 18, 0, S, [
    [0, '#9fb5d3'],
    [0.3, '#bcd0e7'],
    [0.7, '#dbe7f5'],
    [1, '#eef4fc'],
  ]);
  ctx.fillRect(0, horizon + 18, S, S - horizon - 18);
  spot(ctx, 250, 730, 300, 40, [120, 150, 200], 0.28, 2.0, 'source-over');
  spot(ctx, 760, 800, 320, 44, [118, 148, 198], 0.24, 2.0, 'source-over');

  // ---- 小木屋 ----
  const wallTop = 498;
  const wallBottom = 728;
  const wallLeft = 248;
  const wallRight = 632;
  const wall: Pt[] = [
    [wallLeft, wallTop],
    [wallRight, wallTop],
    [wallRight, wallBottom],
    [wallLeft, wallBottom],
  ];
  // 原木墙：每根原木上缘受光、下缘背光，左端露出年轮端面
  for (let y = wallTop, row = 0; y < wallBottom; y += 18, row++) {
    ctx.fillStyle = row % 2 === 0 ? '#6b4a33' : '#5e402c';
    ctx.fillRect(wallLeft, y, wallRight - wallLeft, 18);
    ctx.fillStyle = 'rgba(255,222,184,0.12)';
    ctx.fillRect(wallLeft, y, wallRight - wallLeft, 3);
    ctx.fillStyle = 'rgba(20,10,6,0.46)';
    ctx.fillRect(wallLeft, y + 16, wallRight - wallLeft, 2);
    circle(ctx, wallLeft, y + 9, 8.4, '#8d6648');
    circle(ctx, wallLeft, y + 9, 4.4, '#664732');
  }
  // 墙面整体的明暗：上方接住天光与雪的反光，下方沉下去
  ctx.save();
  clipPoly(ctx, wall);
  ctx.fillStyle = linear(ctx, 0, wallTop, 0, wallBottom, [
    [0, 'rgba(190,215,255,0.2)'],
    [0.5, 'rgba(0,0,0,0)'],
    [1, 'rgba(10,6,20,0.34)'],
  ]);
  ctx.fillRect(wallLeft, wallTop, wallRight - wallLeft, wallBottom - wallTop);
  ctx.restore();

  // 山墙：竖向木板，中间一扇亮着光的圆窗。山墙与原木墙同宽，屋顶的雪檐从它两条斜边探出去
  const gable: Pt[] = [
    [wallLeft, wallTop],
    [wallRight, wallTop],
    [440, 318],
  ];
  ctx.save();
  clipPoly(ctx, gable);
  ctx.fillStyle = '#4e3524';
  ctx.fillRect(200, 300, 480, 210);
  ctx.strokeStyle = 'rgba(20,10,6,0.3)';
  ctx.lineWidth = 1.5;
  for (let x = 216; x < 676; x += 14) {
    ctx.beginPath();
    ctx.moveTo(x, 300);
    ctx.lineTo(x, wallTop);
    ctx.stroke();
  }
  ctx.fillStyle = linear(ctx, 0, 318, 0, wallTop, [
    [0, 'rgba(190,215,255,0.16)'],
    [1, 'rgba(0,0,0,0.2)'],
  ]);
  ctx.fillRect(200, 300, 480, 210);
  ctx.restore();
  circle(ctx, 440, 440, 27, '#2b1c11');
  circle(ctx, 440, 440, 21, disc(ctx, 434, 433, 26, '#fff6cc', '#ffad4e'));
  ctx.fillStyle = '#2b1c11';
  ctx.fillRect(438.5, 419, 3, 42);
  ctx.fillRect(419, 438.5, 42, 3);

  // 炊烟：从烟囱口弯弯曲曲地向上飘，越远越淡越散
  for (const [x, y, rx, ry, a] of [
    [566, 318, 24, 17, 0.3],
    [582, 282, 32, 22, 0.24],
    [606, 240, 43, 28, 0.17],
    [640, 196, 58, 36, 0.11],
    [684, 150, 76, 44, 0.06],
  ]) {
    spot(ctx, x, y, rx, ry, [226, 230, 240], a, 1.8, 'source-over');
  }
  // 烟囱
  ctx.fillStyle = linear(ctx, 540, 0, 586, 0, [
    [0, '#6d4a44'],
    [1, '#4a2f2b'],
  ]);
  ctx.fillRect(540, 328, 46, 96);
  ctx.fillStyle = 'rgba(0,0,0,0.24)';
  for (let y = 340, row = 0; y < 424; y += 12, row++) {
    ctx.fillRect(540, y, 46, 1.5);
    ctx.fillRect(540 + (row % 2 === 0 ? 23 : 11), y - 12, 1.5, 12);
  }
  ctx.fillStyle = '#3d2622';
  ctx.fillRect(534, 320, 58, 9);
  ctx.fillStyle = linear(ctx, 0, 309, 0, 322, [
    [0, '#ffffff'],
    [1, '#dfe9f7'],
  ]);
  ctx.beginPath();
  ctx.moveTo(532, 322);
  ctx.quadraticCurveTo(530, 309, 542, 309);
  ctx.lineTo(574, 309);
  ctx.quadraticCurveTo(588, 309, 594, 322);
  ctx.closePath();
  ctx.fill();

  // 窗与门
  const windowPane = (x: number, y: number, w: number, h: number): void => {
    ctx.fillStyle = '#2b1c11';
    ctx.fillRect(x - 8, y - 8, w + 16, h + 16);
    ctx.fillStyle = linear(ctx, x, y, x + w, y + h, [
      [0, '#fff4c4'],
      [0.5, '#ffc565'],
      [1, '#f39236'],
    ]);
    ctx.fillRect(x, y, w, h);
    // 玻璃上的一道斜向反光
    poly(
      ctx,
      [
        [x + w * 0.12, y],
        [x + w * 0.44, y],
        [x + w * 0.1, y + h],
        [x - w * 0.22, y + h],
      ],
      'rgba(255,255,255,0.22)',
    );
    ctx.fillStyle = '#2b1c11';
    ctx.fillRect(x + w / 2 - 3, y, 6, h);
    ctx.fillRect(x, y + h * 0.46 - 3, w, 6);
    // 窗台与窗台上的雪
    ctx.fillStyle = '#3a2718';
    ctx.fillRect(x - 14, y + h + 8, w + 28, 7);
    ctx.fillStyle = '#f6f9ff';
    ctx.beginPath();
    ctx.moveTo(x - 14, y + h + 10);
    ctx.quadraticCurveTo(x + w * 0.3, y + h + 1, x + w * 0.55, y + h + 7);
    ctx.quadraticCurveTo(x + w * 0.9, y + h + 2, x + w + 14, y + h + 10);
    ctx.closePath();
    ctx.fill();
  };
  windowPane(280, 570, 82, 96);
  windowPane(520, 570, 82, 96);

  const doorLeft = 404;
  const doorRight = 476;
  ctx.fillStyle = '#2b1c11';
  ctx.fillRect(doorLeft - 8, 562, doorRight - doorLeft + 16, wallBottom - 562);
  ctx.fillStyle = linear(ctx, doorLeft, 0, doorRight, 0, [
    [0, '#4c311d'],
    [1, '#341f12'],
  ]);
  ctx.fillRect(doorLeft, 570, doorRight - doorLeft, wallBottom - 570);
  ctx.strokeStyle = 'rgba(0,0,0,0.32)';
  ctx.lineWidth = 1.6;
  ctx.strokeRect(doorLeft + 9, 632, doorRight - doorLeft - 18, 82);
  circle(ctx, doorRight - 11, 682, 3.6, '#d8b45a');
  // 门上的花环：松枝环 + 红果 + 小蝴蝶结
  ctx.strokeStyle = '#2f6b3a';
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.arc(440, 602, 18, 0, TAU);
  ctx.stroke();
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = '#1c4a27';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(440, 602, 18, 0, TAU);
  ctx.stroke();
  ctx.setLineDash([]);
  circle(ctx, 428, 592, 3, '#e03c46');
  circle(ctx, 454, 596, 3, '#e03c46');
  circle(ctx, 444, 617, 3, '#e03c46');
  poly(
    ctx,
    [
      [440, 582],
      [429, 575],
      [429, 589],
    ],
    '#d8303c',
  );
  poly(
    ctx,
    [
      [440, 582],
      [451, 575],
      [451, 589],
    ],
    '#d8303c',
  );

  // 屋顶：这是正面山墙式的木屋，两个坡面在山墙的左右后方。正面看到的是沿山墙两条斜边的厚雪檐——
  // 从屋脊一直搭到檐角，越往下越厚，内缘垂着一排圆齿、齿尖挂着冰凌；山墙本身（木板 + 圆窗）露在外面。
  // （早先的画法把整个屋顶三角形都盖上了雪，连圆窗都埋在里面，雪面上只剩一团来历不明的光斑）
  const ridge: Pt = [440, 310];
  const snowFill = linear(ctx, 0, 290, 0, 524, [
    [0, '#ffffff'],
    [0.55, '#f3f7fd'],
    [1, '#d3e0f2'],
  ]);
  for (const side of [-1, 1]) {
    const corner: Pt = [440 + side * 200, 504];
    const len = Math.hypot(corner[0] - ridge[0], corner[1] - ridge[1]);
    // 沿斜边向下的单位方向 u，与指向屋面那一侧（山墙外上方）的单位法向 n
    const ux = (corner[0] - ridge[0]) / len;
    const uy = (corner[1] - ridge[1]) / len;
    const nx = uy * side;
    const ny = -ux * side;
    /** 斜边上参数 t 处（0 是屋脊，1 是檐角）沿法向偏移 d 的点；d 为负表示偏进山墙 */
    const at = (t: number, d: number): Pt => [
      ridge[0] + (corner[0] - ridge[0]) * t + nx * d,
      ridge[1] + (corner[1] - ridge[1]) * t + ny * d,
    ];
    /** 夹在两条偏移线之间的带子 */
    const band = (a: (t: number) => number, b: (t: number) => number): Pt[] => {
      const pts: Pt[] = [];
      const steps = 30;
      for (let i = 0; i <= steps; i++) pts.push(at(i / steps, a(i / steps)));
      for (let i = steps; i >= 0; i--) pts.push(at(i / steps, b(i / steps)));
      return pts;
    };
    // 雪檐投在山墙上的影（离雪檐越远越淡），以及露出一条边的深色封檐板
    poly(
      ctx,
      band(() => -36, () => -8),
      linear(ctx, ridge[0] - nx * 8, ridge[1] - ny * 8, ridge[0] - nx * 36, ridge[1] - ny * 36, [
        [0, 'rgba(20,10,6,0.34)'],
        [1, 'rgba(20,10,6,0)'],
      ]),
    );
    poly(ctx, band(() => -8, () => 2), '#2a1a12');
    // 雪檐本体
    const outer = (t: number): number => 14 + 16 * t + 5 * Math.sin(Math.PI * t);
    const tooth = (t: number): number => Math.pow(Math.abs(Math.sin(t * Math.PI * 8.5)), 1.4) * 13;
    const inner = (t: number): number => 3 + tooth(t);
    poly(ctx, band(inner, outer), snowFill);
    // 垂下来的那一排圆齿背光，带一点蓝
    poly(ctx, band(inner, (t) => inner(t) + 7), 'rgba(132,162,212,0.36)');
    // 檐角与屋脊各补一团雪，把生硬的切口藏起来
    circle(ctx, ...at(0.94, 10), 13, snowFill);
    circle(ctx, 440 - side * 3, 302, 13, snowFill);
    // 冰凌挂在圆齿的齿尖上，竖直向下
    for (const [t, len] of [
      [0.294, 18],
      [0.412, 12],
      [0.529, 24],
      [0.647, 14],
      [0.765, 20],
      [0.882, 11],
    ] as const) {
      const [ix, iy] = at(t, inner(t) - 1);
      poly(
        ctx,
        [
          [ix - 3.2, iy],
          [ix + 3.2, iy],
          [ix, iy + len],
        ],
        'rgba(240,247,255,0.94)',
      );
    }
  }

  // 窗光：屋外的辉光 + 雪地上被拉长的光斑 + 门口壁灯
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const wx of [321, 561]) {
    spot(ctx, wx, 618, 150, 128, [255, 178, 92], 0.44, 2.4);
    poly(
      ctx,
      [
        [wx - 46, 676],
        [wx + 46, 676],
        [wx + 104, 800],
        [wx - 104, 800],
      ],
      linear(ctx, 0, 676, 0, 800, [
        [0, 'rgba(255,184,104,0.42)'],
        [1, 'rgba(255,184,104,0)'],
      ]),
    );
  }
  spot(ctx, 440, 440, 70, 70, [255, 190, 110], 0.42, 2.4);
  spot(ctx, 500, 612, 46, 46, [255, 200, 120], 0.5, 2.2);
  ctx.restore();
  ctx.fillStyle = '#2b1c11';
  ctx.fillRect(497, 598, 6, 16);
  circle(ctx, 500, 612, 5.4, '#fff0b8');

  // 屋子在雪地上投下的冷色影子
  poly(
    ctx,
    [
      [wallRight, wallBottom],
      [wallLeft, wallBottom],
      [wallLeft - 40, wallBottom + 52],
      [wallRight + 70, wallBottom + 64],
    ],
    linear(ctx, wallRight, 0, wallRight + 220, 0, [
      [0, 'rgba(96,126,180,0.44)'],
      [1, 'rgba(96,126,180,0)'],
    ]),
  );

  // 屋旁的圣诞树与彩灯
  spruce(
    ctx,
    rng,
    748,
    772,
    262,
    184,
    {
      boughs: linear(ctx, 0, 510, 0, 772, [
        [0, '#1a4232'],
        [1, '#0c2219'],
      ]),
      snow: 'rgba(238,246,255,0.9)',
      trunk: '#2e1c10',
    },
  );
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const bulb: Rgb[] = [
    [255, 96, 96],
    [255, 208, 104],
    [112, 222, 255],
  ];
  for (let i = 0; i < 16; i++) {
    // 彩灯挂在树冠轮廓略靠内的位置
    const t = 0.1 + rng() * 0.82;
    const side = rng() < 0.5 ? -1 : 1;
    const x = 748 + side * 92 * Math.pow(t, 0.8) * (0.35 + rng() * 0.55);
    const y = 772 - 262 + 262 * 0.05 + 262 * 0.9 * t + rng() * 8;
    const color = bulb[i % 3];
    mote(ctx, x, y, 13, color, 0.9, 2.0);
    dot(ctx, x, y, 2.4, [255, 252, 240]);
  }
  mote(ctx, 748, 484, 30, [255, 226, 150], 0.95, 2.0);
  sparkle(ctx, 748, 484, 30, [255, 246, 214], 0.9);
  dot(ctx, 748, 484, 3.6, [255, 252, 236]);
  ctx.restore();

  // 屋左的雪人：两个雪球、一条红围巾、胡萝卜鼻子。雪球被天光照着，亮面偏白、背光面偏蓝
  const snowBall: Stops = [
    [0, '#ffffff'],
    [1, '#ccdaeb'],
  ];
  circle(ctx, 170, 760, 44, linear(ctx, 140, 726, 200, 798, snowBall));
  circle(ctx, 172, 698, 31, linear(ctx, 150, 676, 194, 724, snowBall));
  ctx.fillStyle = '#c8323c';
  ctx.fillRect(146, 716, 52, 11);
  ctx.beginPath();
  ctx.moveTo(188, 720);
  ctx.lineTo(206, 724);
  ctx.lineTo(200, 764);
  ctx.lineTo(186, 758);
  ctx.closePath();
  ctx.fill();
  circle(ctx, 162, 690, 3.2, '#1a1a22');
  circle(ctx, 182, 690, 3.2, '#1a1a22');
  poly(
    ctx,
    [
      [172, 697],
      [192, 702],
      [172, 705],
    ],
    '#f08a2e',
  );
  circle(ctx, 170, 748, 3, '#1a1a22');
  circle(ctx, 170, 764, 3, '#1a1a22');
  ctx.strokeStyle = '#4a3322';
  ctx.lineWidth = 3.4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(204, 740);
  ctx.lineTo(232, 704);
  ctx.moveTo(208, 736);
  ctx.lineTo(228, 738);
  ctx.stroke();

  // 近景的雪脊与几棵很小的树
  traceDrift(ctx, 866, 14, 1.2);
  ctx.fillStyle = linear(ctx, 0, 848, 0, S, [
    [0, '#f2f6fd'],
    [1, '#ffffff'],
  ]);
  ctx.fill();
  ctx.fillStyle = '#1b3157';
  fir(ctx, 84, 908, 118, 86, 5);
  fir(ctx, 866, 908, 96, 70, 5);
  ctx.fillStyle = '#223962';
  fir(ctx, 142, 912, 82, 60, 4);

  snowflakes(ctx, rng, [
    [90, 1, 2, 0.4, 0.7],
    [30, 2.2, 4, 0.6, 0.95],
  ]);
  grain(ctx, rng, 2.5);
  vignette(ctx, 0.3);
}

// ---------------------------------------------------------------------------
// 目录
// ---------------------------------------------------------------------------

export const DEFAULT_ARTWORKS: readonly DefaultArtwork[] = [
  { id: 'aurora-night', caption: 'Aurora Night', date: '12 · 20', paint: paintAuroraNight },
  { id: 'first-snow', caption: 'First Snow', date: '12 · 21', paint: paintFirstSnow },
  { id: 'cozy-lights', caption: 'Cozy Lights', date: '12 · 22', paint: paintCozyLights },
  { id: 'gift-box', caption: 'Gift Box', date: '12 · 23', paint: paintGiftBox },
  { id: 'starry-tree', caption: 'Starry Tree', date: '12 · 24', paint: paintStarryTree },
  { id: 'winter-cabin', caption: 'Winter Cabin', date: '12 · 25', paint: paintWinterCabin },
];

/** FNV-1a：由画作 id 得到固定的随机种子 */
function seedOf(id: string): number {
  let hash = 0x811c9dc5;
  for (const ch of id) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 渲染一张默认画作 */
export function renderArtwork(art: DefaultArtwork, size = ARTWORK_SIZE): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  // 末尾要 getImageData / putImageData 铺一层颗粒：声明 willReadFrequently 让画布留在内存里，
  // 既省掉显卡回读，也不会在控制台里留下「多次回读」的警告
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx) {
    ctx.scale(size / S, size / S);
    art.paint(ctx, mulberry32(seedOf(art.id)));
  }
  return canvas;
}

/** 渲染全部默认画作（顺序与 DEFAULT_ARTWORKS 一致） */
export function renderAllArtworks(size = ARTWORK_SIZE): HTMLCanvasElement[] {
  return DEFAULT_ARTWORKS.map((art) => renderArtwork(art, size));
}
