import { describe, expect, it } from 'vitest';
import {
  BUILD_TIMELINE,
  SPIRAL_STRANDS,
  SPIRAL_TURNS,
  STRAND_SPAN,
  STRAND_START,
  TREE,
  branchPoint,
  envelopeRadius,
  skirtFactor,
  spiralParamFor,
  spiralPoint,
  strandCometT,
  treeHeight,
} from '../../src/particles/treeShape';
import { Vector3 } from 'three';

describe('treeShape · 树的几何', () => {
  it('树冠底部半径等于设定值，并随高度单调收窄到接近 0', () => {
    expect(envelopeRadius(0)).toBeCloseTo(TREE.baseRadius + 0.06, 6);
    expect(envelopeRadius(1)).toBeCloseTo(0.06, 6);
    let previous = Infinity;
    for (let h = 0; h <= 1.0001; h += 0.05) {
      const r = envelopeRadius(h);
      expect(r).toBeLessThanOrEqual(previous + 1e-9);
      previous = r;
    }
  });

  it('枝层轮廓有台阶：枝梢系数为 1，贴树干处约 0.4', () => {
    expect(skirtFactor(0)).toBe(1);
    expect(skirtFactor(1)).toBeCloseTo(0.4, 6);
    expect(skirtFactor(0.5)).toBeGreaterThan(skirtFactor(1));
  });

  it('枝条从树干伸向枝梢，枝梢落在该层下边缘高度', () => {
    for (let tier = 0; tier < TREE.tiers; tier++) {
      const root = branchPoint(tier, 0.7, 0.02);
      const tip = branchPoint(tier, 0.7, 1);
      expect(Math.hypot(root.x, root.z)).toBeLessThan(0.3);
      const hBottom = tier / TREE.tiers;
      expect(tip.y).toBeCloseTo(treeHeight(hBottom), 6);
      // 枝梢比枝条根部更低（下垂）
      expect(tip.y).toBeLessThan(root.y);
    }
  });

  it('树的高度范围正确', () => {
    expect(treeHeight(0)).toBe(TREE.baseY);
    expect(treeHeight(1)).toBe(TREE.topY);
    expect(treeHeight(-1)).toBe(TREE.baseY);
    expect(treeHeight(2)).toBe(TREE.topY);
  });
});

describe('treeShape · 螺旋光带', () => {
  it('光带自底部盘旋到顶部，半径贴合枝梢包络', () => {
    for (let strand = 0; strand < SPIRAL_STRANDS; strand++) {
      const bottom = spiralPoint(strand, 0);
      const top = spiralPoint(strand, 1);
      expect(bottom.y).toBeCloseTo(TREE.baseY, 6);
      expect(top.y).toBeCloseTo(TREE.topY, 6);
      expect(Math.hypot(bottom.x, bottom.z)).toBeCloseTo(envelopeRadius(0) * 0.97 + 0.14, 6);
      expect(Math.hypot(top.x, top.z)).toBeCloseTo(envelopeRadius(1) * 0.97 + 0.14, 6);
    }
  });

  it('绕树的总圈数等于设定值', () => {
    let previous = spiralPoint(0, 0);
    let turns = 0;
    const angle = (v: Vector3): number => Math.atan2(v.z, v.x);
    for (let i = 1; i <= 2000; i++) {
      const point = spiralPoint(0, i / 2000);
      // 把相邻两帧的角度差展开到 (-π, π]，去掉过 ±π 时的跳变
      let delta = angle(point) - angle(previous);
      if (delta > Math.PI) delta -= Math.PI * 2;
      if (delta < -Math.PI) delta += Math.PI * 2;
      turns += delta;
      previous = point;
    }
    expect(turns / (Math.PI * 2)).toBeCloseTo(SPIRAL_TURNS, 1);
  });

  it('spiralParamFor 是 spiralPoint 的逆：光带上的点回到自己的参数', () => {
    for (let strand = 0; strand < SPIRAL_STRANDS; strand++) {
      for (let i = 0; i <= 40; i++) {
        const t = i / 40;
        const param = spiralParamFor(spiralPoint(strand, t), strand);
        // 允许落在相邻一圈的等价解上
        const direct = Math.abs(param - t);
        const wrapped = Math.abs(param - (t - 1 / SPIRAL_TURNS));
        expect(direct < 1e-6 || wrapped < 1e-6).toBe(true);
      }
    }
  });

  it('彗星按光带顺序错峰出发，构建完成时全部走完', () => {
    for (let strand = 0; strand < SPIRAL_STRANDS; strand++) {
      expect(strandCometT(strand, 0)).toBe(0);
      expect(strandCometT(strand, STRAND_START[strand])).toBe(0);
      expect(strandCometT(strand, STRAND_START[strand] + STRAND_SPAN)).toBe(1);
      expect(strandCometT(strand, 1)).toBe(1);
      expect(strandCometT(strand, STRAND_START[strand] + STRAND_SPAN / 2)).toBeCloseTo(0.5, 6);
    }
    // 最后一条光带在 BUILD_TIMELINE.strands 的结束点之前完成
    expect(STRAND_START[SPIRAL_STRANDS - 1] + STRAND_SPAN).toBeCloseTo(BUILD_TIMELINE.strands[1], 6);
  });

  it('片头时间线各阶段按先后排列', () => {
    const tl = BUILD_TIMELINE;
    expect(tl.genesis[0]).toBe(0);
    expect(tl.genesis[1]).toBeLessThanOrEqual(tl.streak[1]);
    expect(tl.streak[1]).toBeCloseTo(tl.strands[0], 6);
    expect(tl.strands[1]).toBeLessThanOrEqual(tl.starIgnite[0]);
    expect(tl.starIgnite[1]).toBeLessThan(tl.ornaments[1]);
    expect(tl.rings[1]).toBe(1);
  });

  it('spiralParamFor 对任意树内点都给出 0..1 的参数', () => {
    const point = new Vector3(1.2, 3.3, -0.8);
    for (let strand = 0; strand < SPIRAL_STRANDS; strand++) {
      const param = spiralParamFor(point, strand);
      expect(param).toBeGreaterThanOrEqual(0);
      expect(param).toBeLessThanOrEqual(1);
    }
  });
});
