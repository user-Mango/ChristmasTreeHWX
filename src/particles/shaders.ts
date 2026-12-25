import { TAU } from '../core/math';
import { BURST_GLSL } from './burstTimeline';
import { SPIRAL_STRANDS, SPIRAL_TURNS, STRAND_START, STRAND_SPAN, TREE, TREE_CENTER } from './treeShape';
import { GALAXY } from './treeLayout';

/**
 * 粒子树的 GLSL。
 *
 * 形态相关的数值（树冠尺寸、螺旋光带、爆发时间线）全部从 treeShape.ts / burstTimeline.ts 的常量生成，
 * 而不是在这里再抄一份——否则粒子树与螺旋光带、装饰物、能量核心会各说各话。
 */

const f = (v: number): string => v.toFixed(6);

// treeShape.ts 里直接写在函数体内的几个系数：这里必须与它们逐位一致
const ENVELOPE_POWER = 0.92;
const ENVELOPE_TIP = 0.06;
const SPIRAL_RADIUS_SCALE = 0.97;
const SPIRAL_RADIUS_OFFSET = 0.14;

/** 树的几何 + 螺旋光带：与 treeShape.ts 的同名函数一一对应 */
const SHAPE_GLSL = /* glsl */ `
  const float PI = ${f(Math.PI)};
  const float TAU = ${f(TAU)};
  const vec3 TREE_CENTER = vec3(${f(TREE_CENTER.x)}, ${f(TREE_CENTER.y)}, ${f(TREE_CENTER.z)});
  const float TREE_BASE_Y = ${f(TREE.baseY)};
  const float TREE_HEIGHT_SPAN = ${f(TREE.topY - TREE.baseY)};
  const float TREE_BASE_RADIUS = ${f(TREE.baseRadius)};
  const float SPIRAL_STRANDS = ${f(SPIRAL_STRANDS)};
  const float SPIRAL_TURNS = ${f(SPIRAL_TURNS)};
  const float STRAND_SPAN = ${f(STRAND_SPAN)};

  float envelopeRadius(float h) {
    float t = clamp(h, 0.0, 1.0);
    return TREE_BASE_RADIUS * pow(1.0 - t, ${f(ENVELOPE_POWER)}) + ${f(ENVELOPE_TIP)};
  }

  float treeHeight(float h) {
    return TREE_BASE_Y + TREE_HEIGHT_SPAN * clamp(h, 0.0, 1.0);
  }

  float strandPhase(float strand) {
    return strand / SPIRAL_STRANDS * TAU;
  }

  float strandStart(float strand) {
    return strand < 0.5 ? ${f(STRAND_START[0])} : (strand < 1.5 ? ${f(STRAND_START[1])} : ${f(STRAND_START[2])});
  }

  // 第 strand 条光带在全局构建进度 build 时的彗星头部参数（1 = 已走完）
  float strandCometT(float strand, float build) {
    return clamp((build - strandStart(strand)) / STRAND_SPAN, 0.0, 1.0);
  }

  // 螺旋光带上参数 t 处的空间位置，贴着枝梢外包络
  vec3 spiralPoint(float strand, float t) {
    float tt = clamp(t, 0.0, 1.0);
    float r = envelopeRadius(tt) * ${f(SPIRAL_RADIUS_SCALE)} + ${f(SPIRAL_RADIUS_OFFSET)};
    float phi = strandPhase(strand) + TAU * SPIRAL_TURNS * tt;
    return vec3(cos(phi) * r, treeHeight(tt), sin(phi) * r);
  }

  // 星河的盘面坐标 ↔ 世界坐标：盘面绕 X 轴倾斜 GALAXY_TILT，与 treeLayout.ts 的盘面 → 世界完全一致
  vec3 galaxyToWorld(vec3 disk) {
    return TREE_CENTER + vec3(
      disk.x,
      disk.y * ${f(Math.cos(GALAXY.tilt))} - disk.z * ${f(Math.sin(GALAXY.tilt))},
      disk.y * ${f(Math.sin(GALAXY.tilt))} + disk.z * ${f(Math.cos(GALAXY.tilt))}
    );
  }

  vec3 worldToGalaxy(vec3 world) {
    vec3 g = world - TREE_CENTER;
    return vec3(
      g.x,
      g.y * ${f(Math.cos(GALAXY.tilt))} + g.z * ${f(Math.sin(GALAXY.tilt))},
      -g.y * ${f(Math.sin(GALAXY.tilt))} + g.z * ${f(Math.cos(GALAXY.tilt))}
    );
  }
`;

/** 能量爆发：无状态，只取决于 (基础位置, 距爆发开始的秒数, 方向, 强度) */
const BURST_APPLY_GLSL = /* glsl */ `
  vec3 rotateAxis(vec3 v, vec3 k, float a) {
    float c = cos(a);
    return v * c + cross(k, v) * sin(a) + k * dot(k, v) * (1.0 - c);
  }

  // 聚能收拢到极致时的位置：绕树心转了 (2.4 + 2.4·seed) 弧度后贴在树心附近。
  // 不收成一个点，而是留出半径约 0.7 的一团：能量球要有体积，才不至于每像素叠上成千上万颗粒子。
  vec3 gatheredPosition(vec3 rel, vec3 jitter, float squeeze) {
    float ang = 2.4 + 2.4 * aSeed.x;
    float ca = cos(ang);
    float sa = sin(ang);
    vec2 xz = vec2(ca * rel.x - sa * rel.z, sa * rel.x + ca * rel.z) * 0.22;
    vec3 end = TREE_CENTER + vec3(xz.x, rel.y * 0.12, xz.y);
    return mix(end, TREE_CENTER, squeeze * 0.7) + jitter * (0.07 * smoothstep(0.0, 0.4, squeeze));
  }

  // 把一次爆发施加到基础位置 base 上。t < 0 或已结束 → 原样返回（各个系数为 1）。
  //
  // 能量的分配原则与树形态一样：48k 颗粒子聚到一起时密度会成倍增加，如果每颗还同时变亮，
  // 总能量会高出平时几个数量级，Bloom 直接把整屏刷白。所以各阶段都遵循「靠密度发光、
  // 透明度大幅下调」，整个爆发期间画面的总能量大致控制在平时的 0.1 ~ 1.5 倍。
  void burstApply(vec3 base, float t, vec3 axis, float strength,
                  out vec3 pos, out float glow, out float size, out float alpha) {
    pos = base;
    glow = 1.0;
    size = 1.0;
    alpha = 1.0;
    if (t < 0.0 || t >= BURST_TOTAL) return;

    vec3 rel = base - TREE_CENTER;
    vec3 jitter = vec3(
      sin(uTime * 61.0 + aSeed.x * 91.0),
      sin(uTime * 73.0 + aSeed.y * 77.0),
      sin(uTime * 67.0 + aSeed.z * 83.0)
    );

    // ---- charge：螺旋吸入树心，角速度随进度加快 ----
    if (t < BURST_CHARGE) {
      float c = burstCharge(t);
      float e = c * c * c;                                  // easeIn：先慢后快，蓄力的感觉
      float pull = e * e * e;                               // 收拢集中在最后：前半段树形还在，只是被点亮、开始加速旋转
      float ang = (2.4 + 2.4 * aSeed.x) * e * e;            // 角度随 e² 增长 → 角速度 ∝ e，越近越快
      float ca = cos(ang);
      float sa = sin(ang);
      vec2 xz = vec2(ca * rel.x - sa * rel.z, sa * rel.x + ca * rel.z) * (1.0 - 0.78 * pull);
      pos = TREE_CENTER + vec3(xz.x, rel.y * (1.0 - 0.88 * pull), xz.y);
      glow = 1.0 + 1.1 * e;                                   // 越聚越亮：密度与亮度同时上升，树心先亮起来
      size = 1.0 - 0.3 * e;
      alpha = 1.0 - 0.75 * e;                                 // 聚拢后密度成倍增加，透明度要降得更多才不会糊成白团
      return;
    }

    // ---- hold：在树心高频抖动，单颗粒子的亮度在这里到顶 ----
    if (t < BURST_LIFTOFF) {
      float squeeze = smoothstep(0.0, 1.0, (t - BURST_CHARGE) / BURST_HOLD);
      pos = gatheredPosition(rel, jitter, squeeze);
      glow = 1.7 + 0.6 * squeeze;                           // 2.3：单颗粒子的亮度在整个爆发里到顶
      size = 0.7 + 0.4 * squeeze;
      alpha = 0.28 - 0.1 * squeeze;                         // 透明度很低：能量球靠密度发光，而不是把每颗粒子推亮
      return;
    }

    // ---- flight：高速定向扩散 ----
    float tau = t - BURST_LIFTOFF;
    // 扩散是一个朝挥动方向的「锥」：近处张开得宽（像炸开的一团），飞得越远方向越集中，
    // 最远的那一成半收成一条细长的喷流——这样才看得出「往哪个方向挥的」，
    // 而不是一次各向同性的球形爆炸。
    vec3 radialDir = rel / (length(rel) + 0.15);
    // 距离是长尾分布：多数 4~9；约 14% 的粒子接着往外飞到 9~24，越远越稀。
    // 远飞的距离按平方增长：近端与主云连成一片，远端自然地稀疏下去、淡出——
    // 均匀分布的话喷流的两端都是硬边，看上去像一根长方块。
    float reach = fract(aSeed.x * 13.7);
    float far = step(0.86, aSeed.y);
    float dist = mix(4.0, 9.0, aSeed.w);
    float cone = mix(0.9, 0.2, aSeed.w);
    if (far > 0.5) {
      dist = 9.0 + 15.0 * reach * reach;
      cone = mix(0.22, 0.06, reach);
    }
    // 粒子原来的径向方向决定它在锥的哪一侧：树上相邻的粒子仍然挨在一起飞出去，
    // 喷流里保留着树的结构，不是被打乱后的噪点。
    vec3 side = radialDir - axis * dot(radialDir, axis) + (aSeed.xyz - 0.5) * 0.45 + vec3(0.0, 0.0, 1e-3);
    side = normalize(side);
    vec3 dir = axis * cos(cone) + side * sin(cone);
    dist *= strength;
    float travel = 1.0 - exp(-1.4 * tau);             // 先快后慢
    vec3 offset = dir * (dist * travel);
    // 绕爆发轴的旋转漂移，左右各异
    float spin = tau * (0.15 + 0.35 * aSeed.z) * (aSeed.x > 0.5 ? 1.0 : -1.0);
    offset = rotateAxis(offset, axis, spin);
    // 轻微上浮
    float lift = min(tau, 3.2);
    offset.y += lift * lift * 0.1;
    // 漂浮时的湍流
    float drift = smoothstep(0.3, 2.0, tau) * 0.55;
    offset += vec3(
      sin(uTime * 1.31 + aSeed.x * 43.0 + tau),
      sin(uTime * 1.07 + aSeed.y * 57.0 + 2.0),
      cos(uTime * 1.19 + aSeed.z * 39.0)
    ) * drift;

    // 从蓄势末态平滑接到飞行轨迹上（tau = 0 时两者重合）
    vec3 holdEnd = gatheredPosition(rel, jitter, 1.0);
    pos = mix(holdEnd, TREE_CENTER + offset, smoothstep(0.0, 0.08, tau));

    // 刚冲出来时是炽热的金白色（tau = 0 时与蓄势末态完全一致），一两秒内冷却回常态：
    // 漂浮阶段的粒子恢复银白 / 冰蓝 / 金的本色，而不是一团白光。
    // 透明度回升得慢一些：粒子还挤在中心附近时保持偏淡，中心的星团才不会糊成白团。
    float open = 1.0 - exp(-tau * 20.0);
    glow = 1.0 + 1.2 * exp(-tau * 1.1) + 0.4 * open * exp(-tau * 9.0);
    size = 1.0 + 0.1 * exp(-tau * 2.4) + 0.45 * open * exp(-tau * 3.5);
    alpha = 1.0 - 0.82 * exp(-tau * 1.6);

    // ---- regather：平滑混回基础位置 ----
    float rc = burstRecall(t);
    if (rc > 0.0) {
      float rs = rc * rc * (3.0 - 2.0 * rc);
      float arc = sin(rs * PI);                       // 两端为 0：接得上飞行末态，也接得上基础位置
      vec3 rr = pos - TREE_CENTER;
      float cb = cos(arc * 1.1);
      float sb = sin(arc * 1.1);
      rr.xz = vec2(cb * rr.x - sb * rr.z, sb * rr.x + cb * rr.z) * (1.0 + arc * 0.12);
      rr.y += arc * (aSeed.w - 0.5) * 0.3;
      pos = TREE_CENTER + mix(rr, base - TREE_CENTER, rs);
      glow = mix(glow, 1.0, rs);
      size = mix(size, 1.0, rs);
      alpha = mix(alpha, 1.0, rs);
    }
  }
`;

export const PARTICLE_VERTEX = /* glsl */ `
  attribute vec3 aTree;
  attribute vec3 aGalaxy;
  attribute vec4 aSeed;
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aKind;
  attribute vec2 aBuild;

  uniform float uTime;
  uniform float uMorph;
  uniform float uBuild;
  uniform float uBurstTime;
  uniform vec3 uBurstDir;
  uniform float uBurstStrength;
  // 上一次爆发被新一次打断时冻结的时刻：新的聚能从它的末态平滑接管，避免位置跳变
  uniform float uPrevTime;
  uniform vec3 uPrevDir;
  uniform float uPrevStrength;
  uniform float uViewScale;
  uniform float uFocusDistance;
  uniform float uReflection;
  uniform float uOpacity;
  uniform float uSizeBoost;

  varying vec3 vColor;
  varying float vAlpha;
  varying float vKind;
  varying float vBokeh;
  varying float vPx;

  ${SHAPE_GLSL}

  ${BURST_GLSL}

  ${BURST_APPLY_GLSL}

  void main() {
    float isStar = step(1.5, aKind) * step(aKind, 2.5);
    float isBright = step(0.5, aKind) * step(aKind, 1.5);
    float isEmber = step(2.5, aKind);

    // ---------- 1. 树形态：细微流动 + 沿树面向上循环漂移的流光 ----------
    vec3 p = aTree;
    float f1 = aSeed.x * 61.0;
    float f2 = aSeed.y * 73.0;
    float f3 = aSeed.z * 47.0;
    vec3 flow = vec3(
      sin(uTime * 0.83 + f1) + 0.6 * sin(uTime * 1.71 + f2),
      sin(uTime * 0.61 + f3) + 0.5 * sin(uTime * 1.37 + aSeed.w * 91.0),
      cos(uTime * 0.71 + f2) + 0.6 * cos(uTime * 1.53 + f3)
    );
    // 金色余烬是漂浮在枝叶外面的，游动幅度比贴在枝层上的尘埃大得多
    p += flow * (0.016 + 0.05 * isEmber);

    float hN = clamp((aTree.y - TREE_BASE_Y) / TREE_HEIGHT_SPAN, 0.0, 1.0);
    float rise = fract(aSeed.w + uTime * 0.04);
    // 尘埃沿锥面缓缓上升；余烬则在原地上下游弋
    float riseDy = rise * 0.07 * (1.0 - isEmber) + sin(uTime * 0.37 + aSeed.x * TAU) * 0.25 * isEmber;
    // 沿树面上升时半径要跟着外包络收窄（外包络 ∝ (1 - h)^0.92）
    float taper = 1.0 - 0.92 * riseDy / max(TREE_HEIGHT_SPAN * (1.0 - hN), 0.35);
    p.y += riseDy;
    p.xz *= taper;
    // 流光：刚从下方「冒出来」重新上升的尘埃略亮一些。幅度压着 Bloom 阈值——细尘任何时候都不该发光
    float streamGlow = 1.0 + 0.5 * exp(-rise * 7.0);
    // 沿高度向上传播的亮带：整棵树有缓慢上行的光波
    float wave = pow(0.5 + 0.5 * sin(hN * 7.0 - uTime * 0.75 + aSeed.w * 0.9), 10.0);

    // ---------- 2. 星河形态：较差自转 + 轻微湍流（在盘面坐标里做，粒子不会飘出盘面） ----------
    vec3 g = worldToGalaxy(aGalaxy);
    float rg = length(g.xz);
    float ga = uTime * (0.028 + 0.05 * exp(-rg * 0.35));     // 核球转得快，外侧近似刚体以保住旋臂
    float cg = cos(ga);
    float sg = sin(ga);
    g.xz = vec2(cg * g.x - sg * g.z, sg * g.x + cg * g.z);
    g += vec3(
      sin(g.z * 0.9 + uTime * 0.31) * cos(g.x * 0.6 - uTime * 0.23),
      sin(g.x * 0.8 + uTime * 0.27) * cos(g.z * 0.7 + uTime * 0.19),
      cos(g.x * 0.7 - uTime * 0.29) * sin(g.z * 0.8 + uTime * 0.21)
    ) * (0.05 + 0.012 * rg);
    vec3 galaxyPos = galaxyToWorld(g);

    // ---------- 3. 形态插值：错峰 + 旋涡式的弯曲路径 ----------
    float m = smoothstep(0.0, 1.0, clamp(uMorph * 1.35 - aSeed.z * 0.35, 0.0, 1.0));
    float w = m * (1.0 - m) * 4.0;                            // 过程中最强，两端为 0
    vec3 rel = p - TREE_CENTER;
    // 绕树轴的旋涡：多数同向，少数被卷向反方向，像被气流卷走再舒展
    float swirl = w * (1.0 + 0.9 * aSeed.y) * (aSeed.x < 0.07 ? -1.5 : 1.0);
    float cs = cos(swirl);
    float ss = sin(swirl);
    rel.xz = vec2(cs * rel.x - ss * rel.z, ss * rel.x + cs * rel.z);
    rel.xz *= 1.0 + w * (0.1 + 0.28 * aSeed.x);               // 径向鼓出
    rel.y += sin(m * PI) * (aSeed.w - 0.35) * 0.9;            // 有的上扬、有的下沉
    vec3 pos = mix(TREE_CENTER + rel, galaxyPos, m);

    // 星河状态下点明显放大、透明度只略降、亮度小幅抬升：
    // 散开成银河是这棵树的高光时刻，必须一眼就能看到旋臂的轮廓，而不是一团若有若无的噪点
    float sizeMul = 1.0 + 0.5 * m;
    float alphaMul = 1.0 - 0.12 * m;
    float glowMul = 1.0;

    // ---------- 颜色：星河按半径换成「核球金白 → 臂内冰蓝 → 臂外蓝紫」，保留原有的明暗 ----------
    float rg0 = length(worldToGalaxy(aGalaxy).xz);
    // 色调取得比色板更饱和一些：高亮度的颜色经过 ACES 会被推向白色，不饱和就只剩一片白
    vec3 tint = mix(vec3(1.0, 0.78, 0.46), vec3(0.4, 0.72, 1.0), smoothstep(1.2, 5.5, rg0));
    tint = mix(tint, vec3(0.34, 0.4, 1.0), smoothstep(6.0, 13.0, rg0));
    float lum = dot(aColor, vec3(0.2126, 0.7152, 0.0722));
    // 核球里的粒子（多为树干颗粒，原本很暗）抬到统一的金白亮度——但要克制：
    // 几千颗粒子以加色混合挤在中心，亮度给高了就是一团过曝的白斑，核球的形反而看不见。
    // 四芒星不吃这份提亮：它的面积大，基础亮度一高就会被 Bloom 晕成灰蒙蒙的圆斑——它只在自己闪烁时发光。
    float lumG = mix(0.32 + 0.38 * aSeed.y, lum * 1.1 + 0.03, smoothstep(1.0, 4.0, rg0));
    lumG *= 1.0 - 0.4 * isStar;
    // 正中心再压一档：越靠中心粒子越密，叠加越亮，不压的话核就是一坨白
    lumG *= 1.0 - 0.45 * (1.0 - smoothstep(0.5, 2.6, rg0));
    // 越靠外越暗：视线收在核球与内臂上，外缘只是渐隐的蓝紫
    lumG *= 1.02 - 0.5 * smoothstep(4.0, 14.0, rg0);
    // 散开态整体小幅提亮：银河要亮过夜晚的背景星空才看得出形态，但中心不能跟着再加亮
    lumG *= 1.0 + 0.2 * m * smoothstep(0.8, 3.0, rg0);
    vec3 color = mix(aColor, tint * lumG, m * (1.0 - 0.75 * isEmber));

    // ---------- 4. 螺旋构建：粒子顺着彗星扫过的位置依次从光带飞入 ----------
    if (uBuild < 1.0) {
      float comet = strandCometT(aBuild.y, uBuild);
      float k = clamp((comet - aBuild.x) / 0.10, 0.0, 1.0);
      float e = 1.0 - pow(1.0 - k, 3.0);                      // easeOutCubic
      vec3 origin = spiralPoint(aBuild.y, aBuild.x) + (aSeed.xyz - 0.5) * 0.14;
      vec3 arc = origin - pos;
      vec3 side = vec3(-arc.z, 0.0, arc.x);
      float sideLen = length(side);
      // 飞入时沿切向甩出一点弧线，而不是直线落到终点
      vec3 sideDir = sideLen > 1e-4 ? side / sideLen : vec3(0.0, 0.0, 1.0);
      pos = mix(origin, pos, e) + sideDir * sin(e * PI) * 0.12;
      alphaMul *= k;
      // 余温：刚被点亮时是炽金白色，就位之后在彗星接下来的约四分之一圈里冷却回本色。
      // 彗星身后因此拖着一条看得见的螺旋热痕——「沿螺旋光带依次浮现」靠它才读得出来，
      // 否则粒子一落地就恢复本色，看上去只是树在一层层长高。
      // 热痕的亮度压在 Bloom 阈值附近：发光的主角是螺旋模块的彗星，粒子只做它的尾迹。
      float heat = exp(-max(comet - aBuild.x - 0.10, 0.0) / 0.05);
      color = mix(color, vec3(1.0, 0.84, 0.6) * (0.7 + 0.4 * aSeed.y), heat);
    }

    // ---------- 5. 能量爆发 ----------
    vec3 bPos;
    float bGlow;
    float bSize;
    float bAlpha;
    burstApply(pos, uBurstTime, uBurstDir, uBurstStrength, bPos, bGlow, bSize, bAlpha);
    if (uPrevTime >= 0.0) {
      vec3 pPos;
      float pGlow;
      float pSize;
      float pAlpha;
      burstApply(pos, uPrevTime, uPrevDir, uPrevStrength, pPos, pGlow, pSize, pAlpha);
      float blend = smoothstep(0.0, 0.28, uBurstTime);
      bPos = mix(pPos, bPos, blend);
      bGlow = mix(pGlow, bGlow, blend);
      bSize = mix(pSize, bSize, blend);
      bAlpha = mix(pAlpha, bAlpha, blend);
    }
    pos = bPos;
    // 聚能与扩散初的余晖是暖的：能量球读起来是金白色的，而不是一团冷白
    color = mix(color, color * vec3(1.35, 1.0, 0.6), smoothstep(1.5, 2.3, bGlow));
    // 四芒星安静时的底色不跟着爆发变亮：它的面积大，只要被推过 Bloom 阈值就会晕成一团灰雾。
    // 爆发里星星的亮点来自它自己的闪烁，而不是整体提亮。
    bGlow = mix(bGlow, 1.0 + (bGlow - 1.0) * 0.35, isStar);

    // ---------- 6. 闪烁 / 呼吸 / 点大小 ----------
    // 两个不成公约的正弦相乘 → 不规则的明灭，而不是整齐的呼吸
    float tw = 0.74 + 0.26 * sin(uTime * (1.1 + aSeed.y * 2.2) + aSeed.x * TAU * 13.0)
                    * sin(uTime * (0.7 + aSeed.z * 1.7) + 1.7 + aSeed.w * 6.0);
    float breath = 1.0 + 0.05 * sin(uTime * 1.26);
    glowMul *= 0.8 + 0.45 * (tw - 0.48) / 0.52;
    if (isBright > 0.5) {
      // 亮尘：平时是一颗安静的彩色小点（低于 Bloom 阈值），偶尔猛地一闪越过阈值。
      // 闪烁曲线的底部用 smoothstep 截掉：粒子要么安静、要么干脆地亮起来。
      // 不截的话，任意时刻约有一成的粒子正卡在「略高于阈值」的上升 / 下降沿上，
      // 被 Bloom 晕成一枚枚灰色的小软斑——看上去就像画面发糊。
      float pulse = pow(0.5 + 0.5 * sin(uTime * (0.7 + aSeed.y * 1.5) + aSeed.x * 43.0), 9.0);
      glowMul *= 0.4 + 2.9 * smoothstep(0.5, 1.0, pulse);
    }
    if (isStar > 0.5) {
      // 四芒闪光：大部分时间只是一枚安静的十字星芒，偶尔猛地一闪。
      // 安雷电平要压得足够低：星芒的面积大，只要略微过线（流光、呼吸、核球提亮叠在一起时很容易），
      // 整颗就会被 Bloom 晕成一团灰雾。
      float pulse = pow(0.5 + 0.5 * sin(uTime * (0.8 + aSeed.y * 1.6) + aSeed.x * 50.0), 8.0);
      float spark = smoothstep(0.45, 1.0, pulse);
      tw *= 0.72 + 0.85 * spark;
      glowMul *= 0.34 + 3.2 * spark;
    }
    if (isEmber > 0.5) {
      // 金色余烬缓慢地明灭，像还没熄的炭火
      glowMul *= 0.75 + 0.35 * sin(uTime * (0.5 + aSeed.y) + aSeed.x * TAU);
    }

    vec3 outColor = color * (bGlow * glowMul * breath * streamGlow * (1.0 + 0.3 * wave * (1.0 - m)));
    float outAlpha = uOpacity * bAlpha * alphaMul;
    float worldSize = aSize * uSizeBoost * bSize * sizeMul * tw;

    // ---------- 7. 地面倒影：更暗、更大更软，并且只在贴近地面的一层里 ----------
    // y 方向的镜像不在这里做：倒影对象的世界矩阵本身就是「关于 y = 0 平面的镜像 × 主粒子的世界矩阵」。
    if (uReflection > 0.5) {
      // 镜像后的世界 y 是负的，取反即粒子离地的高度 = 倒影的「深度」
      float depth = max(-(modelMatrix * vec4(pos, 1.0)).y, 0.0);
      // 地面微糙带来的横向扰动：越高（越深）的倒影越散
      float rip = 0.012 * min(depth, 6.0);
      pos.x += sin(pos.z * 2.3 + uTime * 0.9) * rip;
      pos.z += cos(pos.x * 2.1 + uTime * 0.7) * rip;
      // 贴地处的亮度约为主体的 20% ~ 25%，随离地高度指数淡出，到 y ≈ -2.5 只剩约 1%：
      // 看起来是「贴着地面的一层微弱倒影」，而不是一棵完整的倒树
      outAlpha *= 0.5 * exp(-max(depth - 0.6, 0.0) * 0.9);
      worldSize *= 1.8;
      outColor *= vec3(0.85, 0.95, 1.15);                     // 地面反光偏冷
    }

    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    float viewDist = max(-mvPosition.z, 0.01);

    // 近景虚化：视距小于对焦距离的一半时点变大、变淡，模拟焦外光斑
    float near = 1.0 - smoothstep(0.12 * uFocusDistance, 0.5 * uFocusDistance, viewDist);
    float bokeh = 1.0 + 1.5 * near;
    float px = worldSize * uViewScale / viewDist * bokeh;
    gl_PointSize = clamp(px, 1.0, 90.0);
    outAlpha /= bokeh * bokeh;                                // 面积变大 → 同比例变淡
    if (px < 1.0) outAlpha *= px * px;                        // 被钳到最小 1 像素的小点按面积补回
    vPx = px;                                                 // 片元据此决定画法（小点实心 / 大点白核彩边）
    vBokeh = near;

    vColor = outColor;
    vAlpha = outAlpha;
    vKind = aKind;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

export const PARTICLE_FRAGMENT = /* glsl */ `
  uniform float uReflection;

  varying vec3 vColor;
  varying float vAlpha;
  varying float vKind;
  varying float vBokeh;
  varying float vPx;

  void main() {
    if (vAlpha < 0.003) discard;
    vec2 p = gl_PointCoord * 2.0 - 1.0;
    float d = length(p);
    if (d > 1.0) discard;

    float shape;
    if (uReflection > 0.5) {
      // 倒影是一团柔光，没有清晰的边
      shape = exp(-d * d * 3.5) * (1.0 - smoothstep(0.6, 1.0, d));
    } else {
      // 实心小点：中心是平坦的圆盘，边缘只在最外圈收掉——既没有方块感，也不是一团软光斑。
      // 光晕交给 Bloom 去画，片元自己画得越宽，48k 颗叠起来越容易糊成一片。
      float disc = 1.0 - smoothstep(0.62, 1.0, d);
      float halo = exp(-d * 3.2) * 0.06;
      shape = disc + halo * (1.0 - disc);

      if (vKind > 1.5 && vKind < 2.5) {
        // 四芒星：小的亮核 + 沿坐标轴的四条细长光芒。|x|·|y| 的等值线是双曲线，
        // 靠中心宽、到末端尖，正是镜头星芒的形状。系数不能太大：6 ~ 12 像素的点里
        // 光芒的根部只有一两个像素宽，再细就被光栅化吃掉，只剩一个圆点。
        float core = 1.0 - smoothstep(0.22, 0.5, d);
        float rays = pow(clamp(1.0 - abs(p.x * p.y) * 12.0, 0.0, 1.0), 1.6) * (1.0 - smoothstep(0.75, 1.0, d));
        shape = max(core, rays * 0.85);
      }
    }

    if (vBokeh > 0.001) {
      // 焦外光斑：边缘略亮的柔和圆盘
      float bokehDisc = (1.0 - smoothstep(0.55, 1.0, d)) * (0.6 + 0.4 * smoothstep(0.1, 0.8, d));
      shape = mix(shape, bokehDisc * 0.3, vBokeh);
    }

    // 输出线性 HDR。只有个头大、而且确实很亮（正在闪烁）的点才做「白核 + 彩边」：
    // 中心偏白、向外过渡回本色。安静时的大点（十字星芒、亮尘、余烬）保持本色——
    // 高亮度的颜色经过色调映射会整个变白，而如果每颗粒子都带白心，金和冰蓝就只剩边上一圈，
    // 整棵树看起来仍然是白的。
    vec3 col = vColor;
    if (vPx > 3.0) {
      float peak = max(max(vColor.r, vColor.g), vColor.b);
      float hot = smoothstep(1.2, 2.4, peak);
      if (hot > 0.0) {
        float luma = dot(vColor, vec3(0.2126, 0.7152, 0.0722));
        float core = 1.0 - smoothstep(0.0, 0.6, d + max(0.0, 6.0 - vPx) * 0.12);
        col = mix(vColor, vec3(luma), hot * core);
      }
    }
    float a = shape * vAlpha;
    gl_FragColor = vec4(col * a, a);
  }
`;
