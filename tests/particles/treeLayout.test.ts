import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import { TAU } from '../../src/core/math';
import { SPIRAL_STRANDS, SPIRAL_TURNS, TREE, TREE_CENTER, envelopeRadius, spiralPoint } from '../../src/particles/treeShape';
import {
  BUILD_T_MAX,
  BRIGHTNESS,
  GALAXY,
  LAYOUT_SEED,
  PARTICLE_KIND,
  SIZE_RANGE,
  generateTreeLayout,
  type TreeLayoutData,
} from '../../src/particles/treeLayout';

const ITEM_SIZE = { tree: 3, galaxy: 3, seed: 4, color: 3, size: 1, kind: 1, build: 2 } as const;

const DISTANCE_TOLERANCE = 0.5;

function expectFiniteEvery(data: Float32Array): void {
  for (let i = 0; i < data.length; i++) {
    if (!Number.isFinite(data[i])) throw new Error(`非有限数值：index ${i} = ${data[i]}`);
  }
}

describe('treeLayout：数量与数组长度', () => {
  it.each([0, 1, 7, 1000, 26000, 48000])('count = %i 时每个 attribute 的长度都正确', (count) => {
    const data = generateTreeLayout(count);
    expect(data.count).toBe(count);
    expect(data.tree).toHaveLength(count * ITEM_SIZE.tree);
    expect(data.galaxy).toHaveLength(count * ITEM_SIZE.galaxy);
    expect(data.seed).toHaveLength(count * ITEM_SIZE.seed);
    expect(data.color).toHaveLength(count * ITEM_SIZE.color);
    expect(data.size).toHaveLength(count * ITEM_SIZE.size);
    expect(data.kind).toHaveLength(count * ITEM_SIZE.kind);
    expect(data.build).toHaveLength(count * ITEM_SIZE.build);
  });

  it('count 向下取整，负数与 NaN 按 0 处理', () => {
    expect(generateTreeLayout(120.9).count).toBe(120);
    expect(generateTreeLayout(-5).count).toBe(0);
    expect(generateTreeLayout(Number.NaN).count).toBe(0);
  });
});

describe('treeLayout：可复现性', () => {
  it('同一种子逐元素相同', () => {
    const a = generateTreeLayout(8000, LAYOUT_SEED);
    const b = generateTreeLayout(8000, LAYOUT_SEED);
    for (const key of Object.keys(ITEM_SIZE) as (keyof typeof ITEM_SIZE)[]) {
      expect(Array.from(b[key])).toEqual(Array.from(a[key]));
    }
  });

  it('不同种子得到不同布局', () => {
    const a = generateTreeLayout(4000, 1);
    const b = generateTreeLayout(4000, 2);
    let same = 0;
    for (let i = 0; i < a.tree.length; i++) if (a.tree[i] === b.tree[i]) same++;
    // 浮点位置几乎不可能撞车，相同元素应当只出现在恰好为 0 的分量上
    expect(same).toBeLessThan(a.tree.length * 0.01);
  });

  it('默认种子是固定的（截图对比依赖它）', () => {
    expect(Array.from(generateTreeLayout(64).tree)).toEqual(Array.from(generateTreeLayout(64, LAYOUT_SEED).tree));
  });
});

describe('treeLayout：取值范围', () => {
  const data: TreeLayoutData = generateTreeLayout(26000);

  it('所有数值有限且非 NaN', () => {
    for (const key of Object.keys(ITEM_SIZE) as (keyof typeof ITEM_SIZE)[]) expectFiniteEvery(data[key]);
  });

  it('树上的位置都在树冠附近：地面以上、树顶以下、半径不超过枝梢加飞絮', () => {
    // 枝梢外包络约 3.06；伸出枝梢的飞絮加上簇内散布的长尾，极少数粒子可以到 4 出头
    const maxRadius = TREE.baseRadius + 1.6;
    const typicalRadius = TREE.baseRadius + 0.9;
    let beyond = 0;
    for (let i = 0; i < data.count; i++) {
      const x = data.tree[i * 3];
      const y = data.tree[i * 3 + 1];
      const z = data.tree[i * 3 + 2];
      expect(y).toBeGreaterThanOrEqual(-0.25);
      expect(y).toBeLessThanOrEqual(TREE.topY + 0.5);
      const rho = Math.hypot(x, z);
      expect(rho).toBeLessThanOrEqual(maxRadius);
      if (rho > typicalRadius) beyond++;
    }
    // 长尾只应该是零星几颗：绝大部分粒子都贴在枝梢附近
    expect(beyond).toBeLessThan(data.count * 0.004);
  });

  it('体积填充段在树冠包络之内（不是空壳，也没有漏到外面）', () => {
    const nSurface = Math.round(data.count * 0.7);
    const nVolume = Math.round(data.count * 0.18);
    for (let i = nSurface; i < nSurface + nVolume; i++) {
      const y = data.tree[i * 3 + 1];
      const h = Math.min(1, Math.max(0, (y - TREE.baseY) / (TREE.topY - TREE.baseY)));
      const rho = Math.hypot(data.tree[i * 3], data.tree[i * 3 + 2]);
      expect(rho).toBeLessThanOrEqual(envelopeRadius(h) + 0.15);
    }
  });

  it('星河位置都在盘面半径加流光的范围之内，没有被甩飞的粒子', () => {
    // 流光最多伸到 outerRadius + 4.6，再加一点散布
    const maxDistance = GALAXY.outerRadius + 5 + DISTANCE_TOLERANCE;
    for (let i = 0; i < data.count; i++) {
      const dx = data.galaxy[i * 3] - TREE_CENTER.x;
      const dy = data.galaxy[i * 3 + 1] - TREE_CENTER.y;
      const dz = data.galaxy[i * 3 + 2] - TREE_CENTER.z;
      expect(Math.hypot(dx, dy, dz)).toBeLessThanOrEqual(maxDistance);
    }
  });

  it('aSeed 是 4 个独立的 [0, 1) 随机数', () => {
    // 逐元素断言 19 万次会很慢（忙时要好几秒，撞上 vitest 的超时），这里只统计越界的个数
    let outOfRange = 0;
    for (let i = 0; i < data.seed.length; i++) {
      if (!(data.seed[i] >= 0 && data.seed[i] < 1)) outOfRange++;
    }
    expect(outOfRange).toBe(0);
  });

  it('aSize 落在该类粒子的尺寸范围内，aColor 为正', () => {
    // lerp 在边界处有 1e-9 量级的浮点误差（lerp(a,b,t≈0) 可能算出略小于 a 的值），容一个微小 epsilon
    const EPS = 1e-6;
    let badSize = 0;
    let badColor = 0;
    for (let i = 0; i < data.count; i++) {
      const range = SIZE_RANGE[data.kind[i]];
      if (!(data.size[i] >= range[0] - EPS && data.size[i] <= range[1] + EPS)) badSize++;
      for (let c = 0; c < 3; c++) if (!(data.color[i * 3 + c] > 0)) badColor++;
    }
    expect(badSize).toBe(0);
    expect(badColor).toBe(0);
  });
});

describe('treeLayout：粒子种类', () => {
  const data: TreeLayoutData = generateTreeLayout(48000);

  it('只出现四种，并且四种都有', () => {
    const kinds = new Set<number>();
    for (let i = 0; i < data.count; i++) kinds.add(data.kind[i]);
    expect([...kinds].sort()).toEqual([PARTICLE_KIND.dust, PARTICLE_KIND.bright, PARTICLE_KIND.star, PARTICLE_KIND.ember]);
  });

  it('只有约一成是「会闪」的粒子（亮尘 / 四芒 / 余烬），其余都是不发光的细尘', () => {
    let dust = 0;
    for (let i = 0; i < data.count; i++) if (data.kind[i] === PARTICLE_KIND.dust) dust++;
    const litRatio = 1 - dust / data.count;
    // 48k 颗的基数下，会闪的超过一成，光晕就会和邻居叠在一起，单颗数不出来
    expect(litRatio).toBeGreaterThan(0.06);
    expect(litRatio).toBeLessThan(0.11);
  });

  it('亮度表与 Bloom 阈值的约定：细尘、以及会闪的粒子在安静时都低于阈值，只有闪烁瞬间越过', () => {
    // 单颗粒子的峰值贡献约为 1.2 × aColor × 着色器里的闪烁系数；aColor = 基色亮度 × 亮度系数（× 簇明暗与方位起伏，中位约 0.9）。
    // 光带只有一条：超过 0.8 就整颗进 Bloom，所以「常态略高于阈值」并不省能量。
    const PEAK = 1.2;
    const SHADE_MID = 0.9;
    const mid = (range: readonly [number, number]): number => (range[0] + range[1]) / 2;
    const level = (range: readonly [number, number], luma: number, twinkle: number): number =>
      PEAK * mid(range) * SHADE_MID * luma * twinkle;
    // 着色器里的闪烁系数：glowMul = 安雷电平 + 闪幅 × spark，spark 取值 0 ~ 1
    const CALM = { bright: 0.4, star: 0.34 } as const;
    const FLASH = { bright: 0.4 + 2.9, star: 0.34 + 3.2 } as const;
    // 基色的亮度（Bloom 高通用的加权：0.299 R + 0.587 G + 0.114 B）
    const LUMA = { silver: 0.93, iceBright: 0.72, star: 0.76, ember: 0.62, deepIce: 0.32 } as const;

    // 银白细尘是细尘里最亮的一种：中位水平落在「看得见、但不发光」的区间
    const dustMid = level(BRIGHTNESS.dust, LUMA.silver, 1);
    expect(dustMid).toBeGreaterThan(0.2);
    expect(dustMid).toBeLessThan(0.55);
    // 亮尘 / 四芒：安静时低于阈值，闪烁时明显高于阈值
    expect(level(BRIGHTNESS.bright, LUMA.iceBright, CALM.bright)).toBeLessThan(0.6);
    expect(level(BRIGHTNESS.bright, LUMA.iceBright, FLASH.bright)).toBeGreaterThan(1.5);
    expect(level(BRIGHTNESS.star, LUMA.star, CALM.star)).toBeLessThan(0.6);
    expect(level(BRIGHTNESS.star, LUMA.star, FLASH.star)).toBeGreaterThan(2);
    // 金色余烬靠颜色而不是亮度存在：不进 Bloom，金色才不会被晕成白点
    expect(level(BRIGHTNESS.ember, LUMA.ember, 1.1)).toBeLessThan(0.8);
    // 内部填充最暗：层与层之间要暗得下去
    expect(level(BRIGHTNESS.volume, LUMA.deepIce, 1)).toBeLessThan(0.3);
  });
});

describe('treeLayout：螺旋构建的揭示顺序', () => {
  const data: TreeLayoutData = generateTreeLayout(5000);
  const head = new Vector3();
  const TURN_ANGLE = TAU * SPIRAL_TURNS; // 光带的参数每增加 1 转过的角度
  // 归属按方位角定：粒子离「它的光带」最多 60°，折成高度是 60° / 圈数 × 树高 ≈ 0.19 个单位
  const MAX_HEIGHT_OFFSET = ((Math.PI / SPIRAL_STRANDS) / TURN_ANGLE) * (TREE.topY - TREE.baseY) + 0.03;
  const angleDelta = (a: number, b: number): number => Math.atan2(Math.sin(a - b), Math.cos(a - b));

  it('光带序号合法，螺旋参数在 [0, BUILD_T_MAX] 之内', () => {
    let bad = 0;
    for (let i = 0; i < data.count; i++) {
      const strand = data.build[i * 2 + 1];
      const t = data.build[i * 2];
      if (strand !== 0 && strand !== 1 && strand !== 2) bad++;
      if (!(t >= 0 && t <= BUILD_T_MAX)) bad++;
    }
    expect(bad).toBe(0);
  });

  it('粒子大致均分给三条光带：每颗彗星都有自己要扫的一片', () => {
    const perStrand = [0, 0, 0];
    for (let i = 0; i < data.count; i++) perStrand[data.build[i * 2 + 1]]++;
    for (const n of perStrand) {
      expect(n).toBeGreaterThan(data.count * 0.25);
      expect(n).toBeLessThan(data.count * 0.4);
    }
  });

  it('每颗粒子归「离它最近的那条光带」：在粒子的高度上，光带与它的方位角相差不超过 60°', () => {
    let worst = 0;
    for (let i = 0; i < data.count; i++) {
      const x = data.tree[i * 3];
      const y = data.tree[i * 3 + 1];
      const z = data.tree[i * 3 + 2];
      const h = Math.min(1, Math.max(0, (y - TREE.baseY) / (TREE.topY - TREE.baseY)));
      const strand = data.build[i * 2 + 1];
      // 光带在该高度上的方位角（与 treeShape.spiralPoint 一致）
      const d = angleDelta(Math.atan2(z, x), (strand / SPIRAL_STRANDS) * TAU + TURN_ANGLE * h);
      if (Math.abs(d) > worst) worst = Math.abs(d);
    }
    expect(worst).toBeLessThanOrEqual(Math.PI / SPIRAL_STRANDS + 1e-3);
  });

  it('揭示参数就是「彗星经过该粒子所在方位角」时的参数：彗星头与粒子同侧、高度相差不到 0.2 个单位', () => {
    // 这样粒子是在彗星头部浮现、再飞进树里的，彗星始终站在已建成区域的最上沿。
    // （曾经取「光带最近一次经过」的参数：彗星要转到粒子下方一个螺距处粒子才出现，
    //   已建成的部分反而比彗星高，构建看起来只是自下而上一层层地填。）
    let checked = 0;
    let worstAngle = 0;
    let worstHeight = 0;
    for (let i = 0; i < data.count; i++) {
      const t = data.build[i * 2];
      const strand = data.build[i * 2 + 1];
      // 被截到边界的（树干以下 / 树顶）不参与。aBuild 是 Float32，0.9 存进去是 0.899999976，
      // 所以要留出容差，否则被截过的粒子会漏过筛选
      if (t <= 0 || t > BUILD_T_MAX - 1e-5) continue;
      const x = data.tree[i * 3];
      const y = data.tree[i * 3 + 1];
      const z = data.tree[i * 3 + 2];
      spiralPoint(strand, t, head);
      // 彗星头就在粒子的方位角上
      worstAngle = Math.max(worstAngle, Math.abs(angleDelta(Math.atan2(z, x), Math.atan2(head.z, head.x))));
      // 高度：树干在树冠底部以下的部分，高度参数被钳到 0，所以拿「钳过的高度」来比
      const h = Math.min(1, Math.max(0, (y - TREE.baseY) / (TREE.topY - TREE.baseY)));
      worstHeight = Math.max(worstHeight, Math.abs(head.y - (TREE.baseY + h * (TREE.topY - TREE.baseY))));
      checked++;
    }
    expect(checked).toBeGreaterThan(data.count * 0.8);
    expect(worstAngle).toBeLessThan(1e-3);
    expect(worstHeight).toBeLessThan(MAX_HEIGHT_OFFSET);
  });

  it('每条光带上，越高的粒子越晚被点亮（构建自下而上）', () => {
    // 把每条光带的粒子按高度排序后，揭示参数不应出现大的倒退
    for (let s = 0; s < SPIRAL_STRANDS; s++) {
      const rows: Array<[number, number]> = [];
      for (let i = 0; i < data.count; i++) {
        if (data.build[i * 2 + 1] !== s) continue;
        rows.push([data.tree[i * 3 + 1], data.build[i * 2]]);
      }
      rows.sort((a, b) => a[0] - b[0]);
      let runningMax = 0;
      let worstBacktrack = 0;
      for (const [, t] of rows) {
        // 归属有 ±60° 的容差，所以允许在 0.05 的参数范围内来回；但不能整体倒着走
        worstBacktrack = Math.max(worstBacktrack, runningMax - t);
        runningMax = Math.max(runningMax, t);
      }
      expect(worstBacktrack).toBeLessThan(0.06);
    }
  });

  it('揭示参数被截到 BUILD_T_MAX，保证彗星走完时全部粒子都已就位', () => {
    // k = (comet - aBuild.x) / 0.10；comet 最大为 1，所以 aBuild.x ≤ 0.9 时 k 必然能到 1
    expect((1 - BUILD_T_MAX) / 0.1).toBeGreaterThan(0.999);
  });
});

describe('treeLayout：星河形态的回归测试', () => {
  it('晕里的粒子不会堆积在盘面的极轴上（曾经形成一条从核球向下的竖线）', () => {
    const data = generateTreeLayout(48000);
    let onAxis = 0;
    for (let i = 0; i < data.count; i++) {
      const x = data.galaxy[i * 3] - TREE_CENTER.x;
      const y = data.galaxy[i * 3 + 1] - TREE_CENTER.y;
      // 只数核球以外、盘面「极轴」附近的粒子
      if (Math.abs(x) < 0.06 && y < -0.7) onAxis++;
    }
    // 修复前约 434 颗；修复后只剩核球边缘的零星几颗
    expect(onAxis).toBeLessThan(data.count * 0.004);
  });

  it('核球大致成球形：四个象限里的粒子数相近', () => {
    const data = generateTreeLayout(48000);
    const quadrant = [0, 0, 0, 0];
    let core = 0;
    for (let i = 0; i < data.count; i++) {
      const x = data.galaxy[i * 3] - TREE_CENTER.x;
      const z = data.galaxy[i * 3 + 2] - TREE_CENTER.z;
      if (Math.hypot(x, z) < 1.2) {
        core++;
        quadrant[(x > 0 ? 1 : 0) + (z > 0 ? 2 : 0)]++;
      }
    }
    expect(core).toBeGreaterThan(data.count * 0.04);
    for (const q of quadrant) expect(q).toBeGreaterThan(core * 0.15);
  });
});

describe('treeLayout：性能', () => {
  it('生成最高档的 48k 颗粒子足够快，可以 synchronous 地切换画质', () => {
    const start = performance.now();
    generateTreeLayout(48000);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});
