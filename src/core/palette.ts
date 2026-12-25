import { Color } from 'three';

/**
 * 统一色板（十六进制，供 THREE.Color 与 Canvas / CSS 共用）。
 * 主题：深空宇宙 + 极光 + 冰蓝 / 银白 / 金色。
 */
export const PALETTE = {
  // 背景与远景
  spaceZenith: 0x02040f,
  spaceHorizon: 0x0a1d42,
  mountain: 0x070d22,
  mountainRim: 0x2b5d8f,
  ground: 0x060b1c,

  // 极光
  auroraGreen: 0x3dffb0,
  auroraTeal: 0x27e6c8,
  auroraCyan: 0x35c8ff,
  auroraBlue: 0x3d7bff,
  auroraViolet: 0x9a6bff,

  // 粒子
  silverWhite: 0xf4f8ff,
  iceBlue: 0x8fd3ff,
  deepIce: 0x4a9fe8,
  gold: 0xffd27a,
  amber: 0xffa53d,

  // 装饰
  ornamentGold: 0xffbe4d,
  ornamentRed: 0xff5a5f,
  ornamentIce: 0xbfeaff,
  starWarm: 0xfff3c4,

  // 地轨
  ringIce: 0x7fd4ff,
  ringTeal: 0x4ff0d0,
} as const;

export const css = (hex: number): string => `#${hex.toString(16).padStart(6, '0')}`;

export const color = (hex: number): Color => new Color(hex);
